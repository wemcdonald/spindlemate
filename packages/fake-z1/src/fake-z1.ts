/**
 * Simulator of the Makera Z1 network interface (TCP framed protocol + UDP discovery).
 *
 * Coordinate convention: machine coordinates (MPos) are negative away from the home
 * position, which is 0,0,0 (Smoothie/Carvera style). Travel limits:
 *   X [-300, 0]  Y [-200, 0]  Z [-100, 0]   (A/B axes are reported but fixed)
 * WPos = MPos - wco, where wco is the G54 offset (set via `G10 L20 P0`).
 * Motion always runs at `speedMmPerSec`; F words are recorded and reported only.
 */
import net from "node:net";
import dgram from "node:dgram";
import { FrameDecoder, FrameType, encodeFrame } from "@mc/protocol";

export type SimState = "Idle" | "Run" | "Home" | "Alarm" | "Hold" | "Tool" | "Sleep";

export interface FakeZ1Options {
  /** default 2222; 0 = ephemeral */
  tcpPort?: number;
  host?: string;
  discovery?: { port: number; address: string; intervalMs: number } | undefined;
  name?: string;
  maxClients?: number;
  speedMmPerSec?: number;
  log?: ((msg: string) => void) | undefined;
}

export const LIMITS = {
  x: [-300, 0],
  y: [-200, 0],
  z: [-100, 0],
} as const;

const TICK_MS = 20;
const JOG_TIMEOUT_MS = 1000;
const EPS = 1e-6;

type Vec = { x: number; y: number; z: number };
type Motion =
  | { kind: "move"; target: Vec }
  | { kind: "home"; target: Vec }
  | { kind: "jog"; dir: Vec; lastKeepalive: number };

const DIR_TREE: Record<string, Array<{ name: string; size: number; date: string }>> = {
  "/sd/gcodes": [
    { name: ".md5/", size: 0, date: "20260516120042" },
    { name: "Examples/", size: 0, date: "20260516120042" },
    { name: ".lz/", size: 0, date: "20260529083546" },
    { name: "goto-pack-pos-z1.nc", size: 54, date: "20260529165326" },
    { name: "TopClamp.nc", size: 214495, date: "20260602104532" },
    { name: "menorah-setup1-dish-hole.nc", size: 2695291, date: "20261129022240" },
    { name: "menorah-setup2-probe.nc", size: 1319, date: "20261129203802" },
    { name: "menorah-setup2-v3.nc", size: 480385, date: "20261129205452" },
  ],
  "/sd/gcodes/Examples": [
    { name: "circle.nc", size: 1842, date: "20260516120042" },
    { name: "facing.nc", size: 5310, date: "20260516120042" },
  ],
  "/sd/gcodes/.md5": [],
  "/sd/gcodes/.lz": [],
};

const enc = new TextEncoder();
const dec = new TextDecoder();
const f4 = (n: number) => (Math.abs(n) < 5e-5 ? 0 : n).toFixed(4);

interface Client {
  sock: net.Socket;
  decoder: FrameDecoder;
}

export class FakeZ1 {
  readonly opts: Required<Omit<FakeZ1Options, "discovery" | "log">> & Pick<FakeZ1Options, "discovery" | "log">;
  state: SimState = "Idle";
  homed = false;
  mpos: Vec = { x: -10, y: -10, z: -10 };
  wco: Vec = { x: 0, y: 0, z: 0 };
  feed = 2000;
  spindleRpm = 0;
  tool = 0;
  tlo = 0;
  haltReason = 0;
  light = false;
  busy = false;
  absolute = true;
  private motion: Motion | undefined;
  private pendingOk: Array<() => void> = [];
  private clients = new Set<Client>();
  private server: net.Server | undefined;
  private tick: NodeJS.Timeout | undefined;
  private udp: dgram.Socket | undefined;
  private udpTimer: NodeJS.Timeout | undefined;
  private silentUntil = 0;
  private lastTick = 0;
  private port = 0;

  constructor(options: FakeZ1Options = {}) {
    this.opts = {
      tcpPort: options.tcpPort ?? 2222,
      host: options.host ?? "127.0.0.1",
      name: options.name ?? "FakeZ1",
      maxClients: options.maxClients ?? 1,
      speedMmPerSec: options.speedMmPerSec ?? 50,
      discovery: options.discovery,
      log: options.log,
    };
  }

  async start(): Promise<{ tcpPort: number }> {
    this.server = net.createServer((s) => this.onConnection(s));
    await new Promise<void>((res, rej) => {
      this.server!.once("error", rej);
      this.server!.listen(this.opts.tcpPort, this.opts.host, () => res());
    });
    this.port = (this.server.address() as net.AddressInfo).port;
    this.lastTick = Date.now();
    this.tick = setInterval(() => this.step(), TICK_MS);
    const d = this.opts.discovery;
    if (d) {
      this.udp = dgram.createSocket("udp4");
      this.udp.on("error", (e) => this.log(`udp error ${e.message}`));
      this.udp.bind(0, () => {
        this.udp?.setBroadcast(true);
      });
      const send = () => {
        const ip = d.address.startsWith("127.") ? "127.0.0.1" : this.opts.host;
        const msg = `${this.opts.name},${ip},${this.port},${this.busy ? 1 : 0},${this.state}`;
        this.udp?.send(msg, d.port, d.address, () => undefined);
      };
      this.udpTimer = setInterval(send, d.intervalMs);
      send();
    }
    return { tcpPort: this.port };
  }

  async stop(): Promise<void> {
    if (this.tick) clearInterval(this.tick);
    if (this.udpTimer) clearInterval(this.udpTimer);
    this.tick = this.udpTimer = undefined;
    try {
      this.udp?.close();
    } catch {
      /* already closed */
    }
    this.udp = undefined;
    this.dropClients();
    const s = this.server;
    this.server = undefined;
    if (s) await new Promise<void>((res) => s.close(() => res()));
  }

  // ---- fault injection ----
  dropClients(): void {
    for (const c of this.clients) c.sock.destroy();
    this.clients.clear();
  }
  goSilent(ms: number): void {
    this.silentUntil = Date.now() + ms;
  }
  setBusy(b: boolean): void {
    this.busy = b;
  }
  raiseAlarm(code: number): void {
    this.motion = undefined;
    this.pendingOk = [];
    this.haltReason = code;
    this.state = "Alarm";
  }
  setState(s: SimState): void {
    this.state = s;
    if (s !== "Run" && s !== "Home") this.motion = undefined;
    if (s !== "Alarm") this.haltReason = 0;
  }

  // ---- connections ----
  private log(m: string): void {
    this.opts.log?.(m);
  }

  private onConnection(sock: net.Socket): void {
    sock.on("error", () => undefined);
    if (this.busy || this.clients.size >= this.opts.maxClients) {
      this.log("rejecting client (busy)");
      sock.end(Buffer.from(encodeFrame(FrameType.Busy, enc.encode("busy\n"))));
      return;
    }
    const client: Client = { sock, decoder: new FrameDecoder() };
    this.clients.add(client);
    this.log("client connected");
    sock.on("close", () => {
      this.clients.delete(client);
      this.log("client disconnected");
    });
    sock.on("data", (chunk) => {
      if (Date.now() < this.silentUntil) return;
      for (const f of client.decoder.push(chunk)) {
        if (f.type === FrameType.Realtime) this.onRealtime(f.payload[0] ?? 0);
        else if (f.type === FrameType.Command) this.onCommand(dec.decode(f.payload).replace(/[\r\n]+$/, "").trim());
      }
    });
  }

  private broadcast(type: number, text: string): void {
    if (Date.now() < this.silentUntil) return;
    const buf = Buffer.from(encodeFrame(type, enc.encode(text)));
    for (const c of this.clients) if (!c.sock.destroyed) c.sock.write(buf);
  }
  private text(t: string): void {
    this.broadcast(FrameType.Text, t);
  }

  // ---- realtime ----
  private onRealtime(b: number): void {
    switch (b) {
      case 0x3f: // ?
        this.broadcast(FrameType.Status, this.statusLine());
        break;
      case 0x21: // !
        if (this.state === "Run") this.state = "Hold";
        break;
      case 0x7e: // ~
        if (this.state === "Hold") this.state = this.motion ? "Run" : "Idle";
        break;
      case 0x18: // soft reset
        this.motion = undefined;
        this.pendingOk = [];
        if (this.state !== "Alarm") this.state = "Idle";
        break;
      case 0x19: // stop continuous jog
        if (this.motion?.kind === "jog") this.endMotion();
        break;
      case 0x1a: // jog keepalive
        if (this.motion?.kind === "jog") this.motion.lastKeepalive = Date.now();
        break;
    }
  }

  statusLine(): string {
    const m = this.mpos;
    const w = { x: m.x - this.wco.x, y: m.y - this.wco.y, z: m.z - this.wco.z };
    const moving = this.motion !== undefined && this.state !== "Hold";
    const h = this.state === "Alarm" ? `|H:${this.haltReason}` : "";
    return (
      `<${this.state}|MPos:${f4(m.x)},${f4(m.y)},${f4(m.z)},0.0000,0.0000` +
      `|WPos:${f4(w.x)},${f4(w.y)},${f4(w.z)},0.0000,0.0000` +
      `|F:${moving ? this.feed.toFixed(1) : "0.0"},${this.feed.toFixed(1)},100.0` +
      `|S:${this.spindleRpm.toFixed(1)},12000.0,100.0,0,40.3,29.0,1,1,0,0` +
      `|T:${this.tool},${this.tlo.toFixed(3)},2|L:0, 0, 0, 0.0,100.0${h}|C:3,1,0,${this.absolute ? 1 : 0}|E:0,0,0,0,0>\n`
    );
  }

  private diagnose(): string {
    return `{S:${this.spindleRpm},12000,0,0,40,28|L:0,0|V:1,42|F:0,0|G:${this.light ? 1 : 0},0,0,0,0|T:${this.tool}|C:1|E:0,0,0,0,0,1,0,0|P:0,0|I:0|RSSI:-73}\n`;
  }

  // ---- commands ----
  private words(args: string[]): Record<string, number> {
    const out: Record<string, number> = {};
    for (const a of args) {
      const m = /^([A-Za-z])(-?\d*\.?\d+)$/.exec(a);
      if (m) out[m[1]!.toUpperCase()] = Number(m[2]);
    }
    return out;
  }

  private onCommand(line: string): void {
    if (!line) return;
    const parts = line.split(/\s+/);
    const cmd = parts[0]!;
    const args = parts.slice(1);
    const lc = cmd.toLowerCase();
    this.log(`cmd: ${line}`);
    if (cmd === "$H") return this.cmdHome();
    if (cmd === "$X") {
      if (this.state === "Alarm") {
        this.state = "Idle";
        this.haltReason = 0;
      }
      return this.text("ok\n");
    }
    if (cmd === "$J") return this.cmdJog(args);
    if (lc === "version") return this.text("version = 1.0.12.0.1.8\n");
    if (lc === "model") return this.text(`model = Z1, 3, 1, 0, ${this.state === "Alarm" ? "Alarm" : "Tool"}\n`);
    if (lc === "sn-get") return this.text("sn = Z1012601H012189\n");
    if (lc === "ftype") return this.text("ftype = nc\r\n");
    if (lc === "diagnose") return this.broadcast(FrameType.Diagnose, this.diagnose());
    if (lc === "ls") return this.cmdLs(args);
    if (lc === "time") return this.text("ok\n");
    if (/^M821$/i.test(cmd)) {
      this.light = true;
      return this.text("ok\n");
    }
    if (/^M822$/i.test(cmd)) {
      this.light = false;
      return this.text("ok\n");
    }
    if (/^M3$/i.test(cmd) || /^M5$/i.test(cmd)) {
      this.spindleRpm = /^M3$/i.test(cmd) ? (this.words(args)["S"] ?? 12000) : 0;
      return this.text("ok\n");
    }
    if (/^G9[01]$/i.test(cmd) && args.length === 0) {
      this.absolute = /^G90$/i.test(cmd);
      return this.text("ok\n");
    }
    if (/^G10$/i.test(cmd)) return this.cmdG10(args);
    if (parts.some((p) => /^G0?[01]$/i.test(p))) return this.cmdG01(parts);
    this.text(`error:Unsupported command - ${line}\n`);
  }

  private cmdHome(): void {
    this.motion = { kind: "home", target: { x: 0, y: 0, z: 0 } };
    this.state = "Home";
    this.haltReason = 0;
    this.pendingOk.push(() => this.text("ok\n"));
  }

  private cmdG10(args: string[]): void {
    const w = this.words(args);
    if (/^L20$/i.test(args[0] ?? "")) {
      for (const k of ["x", "y", "z"] as const) {
        const v = w[k.toUpperCase()];
        if (v !== undefined) this.wco[k] = this.mpos[k] - v;
      }
    }
    this.text("ok\n");
  }

  /** Compute target from words; relative / machine-coords flags. */
  private target(w: Record<string, number>, relative: boolean, machine: boolean): Vec {
    const t = { ...this.mpos };
    for (const k of ["x", "y", "z"] as const) {
      const v = w[k.toUpperCase()];
      if (v === undefined) continue;
      if (relative) t[k] = this.mpos[k] + v;
      else if (machine) t[k] = v;
      else t[k] = v + this.wco[k];
    }
    return t;
  }

  private outOfLimits(t: Vec): boolean {
    return (["x", "y", "z"] as const).some((k) => t[k] < LIMITS[k][0] - EPS || t[k] > LIMITS[k][1] + EPS);
  }

  private beginMove(t: Vec, w: Record<string, number>): boolean {
    if (this.state === "Alarm") {
      this.text("error:Alarm lock\n");
      return false;
    }
    if (w["F"] !== undefined && w["F"] > 0) this.feed = w["F"];
    if (this.outOfLimits(t)) {
      this.raiseAlarm(10);
      this.text("ALARM:10\n");
      return false;
    }
    this.motion = { kind: "move", target: t };
    if (this.state !== "Hold") this.state = "Run";
    return true;
  }

  private cmdG01(args: string[]): void {
    const w = this.words(args);
    const up = args.map((a) => a.toUpperCase());
    const relative = up.includes("G91") || (!up.includes("G90") && !this.absolute);
    if (up.includes("G91")) this.absolute = false;
    if (up.includes("G90")) this.absolute = true;
    const machine = up.includes("G53");
    if (this.beginMove(this.target(w, relative, machine), w)) this.text("ok\n");
  }

  private cmdJog(args: string[]): void {
    // NB: real Z1 sends no "ok" for $J.
    const up = args.map((a) => a.toUpperCase());
    const w = this.words(args);
    if (up.includes("-C")) {
      if (this.state === "Alarm") return this.text("error:Alarm lock\n");
      const dir = { x: Math.sign(w["X"] ?? 0), y: Math.sign(w["Y"] ?? 0), z: Math.sign(w["Z"] ?? 0) };
      if (w["F"] !== undefined && w["F"] > 0) this.feed = w["F"];
      this.motion = { kind: "jog", dir, lastKeepalive: Date.now() };
      this.state = "Run";
      return;
    }
    const relative = !up.includes("G90");
    this.beginMove(this.target(w, relative, up.includes("G53")), w);
  }

  private cmdLs(args: string[]): void {
    const path = (args.filter((a) => !a.startsWith("-"))[0] ?? "/sd/gcodes").replace(/\/+$/, "") || "/";
    const entries = DIR_TREE[path];
    if (!entries) return this.broadcast(FrameType.LoadError, "Load directory error\r\n");
    let chunk = "";
    for (const e of entries) {
      const l = e.name.endsWith("/") ? `${e.name} ${e.size} ${e.date}\r\n` : `${e.name}  ${e.size} ${e.date}\r\n`;
      if (chunk.length + l.length > 4000) {
        this.broadcast(FrameType.LoadInfo, chunk);
        chunk = "";
      }
      chunk += l;
    }
    if (chunk) this.broadcast(FrameType.LoadInfo, chunk);
    this.broadcast(FrameType.LoadFinish, "Load directory finished.\r\n");
  }

  // ---- motion simulation ----
  private endMotion(): void {
    this.motion = undefined;
    if (this.state === "Run" || this.state === "Home" || this.state === "Hold") this.state = "Idle";
    const ok = this.pendingOk;
    this.pendingOk = [];
    for (const f of ok) f();
  }

  private step(): void {
    const now = Date.now();
    const dt = Math.min((now - this.lastTick) / 1000, 0.2);
    this.lastTick = now;
    const m = this.motion;
    if (!m || this.state === "Hold" || this.state === "Alarm") return;
    const dist = this.opts.speedMmPerSec * dt;
    if (m.kind === "jog") {
      if (now - m.lastKeepalive > JOG_TIMEOUT_MS) return this.endMotion();
      const len = Math.hypot(m.dir.x, m.dir.y, m.dir.z);
      if (len === 0) return this.endMotion();
      let clamped = false;
      for (const k of ["x", "y", "z"] as const) {
        const v = this.mpos[k] + (m.dir[k] / len) * dist;
        const c = Math.min(LIMITS[k][1], Math.max(LIMITS[k][0], v));
        if (c !== v) clamped = true;
        this.mpos[k] = c;
      }
      if (clamped) this.endMotion(); // continuous jog stops at the travel limit
      return;
    }
    const d = { x: m.target.x - this.mpos.x, y: m.target.y - this.mpos.y, z: m.target.z - this.mpos.z };
    const len = Math.hypot(d.x, d.y, d.z);
    if (len <= dist) {
      this.mpos = { ...m.target };
      if (m.kind === "home") this.homed = true;
      return this.endMotion();
    }
    for (const k of ["x", "y", "z"] as const) this.mpos[k] += (d[k] / len) * dist;
  }
}
