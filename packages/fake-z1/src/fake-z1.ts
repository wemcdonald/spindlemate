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
import { createHash } from "node:crypto";
import { FrameDecoder, FrameType, encodeFrame, type Frame } from "@mc/protocol";

export type SimState = "Idle" | "Run" | "Home" | "Alarm" | "Hold" | "Tool" | "Sleep" | "Pause";

export interface FakeZ1Options {
  /** default 2222; 0 = ephemeral */
  tcpPort?: number;
  host?: string;
  discovery?: { port: number; address: string; intervalMs: number } | undefined;
  name?: string;
  maxClients?: number;
  speedMmPerSec?: number;
  /** how long `play` takes to run a job to completion; default 3000 */
  playDurationMs?: number;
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

interface SdEntry {
  dir: boolean;
  size: number;
  date: string;
  /** undefined for seeded files whose content we don't have */
  data: Uint8Array | undefined;
}

const SEED: Array<[string, boolean, number, string]> = [
  ["/sd", true, 0, "20260516120042"],
  ["/sd/gcodes", true, 0, "20260516120042"],
  ["/sd/gcodes/.md5", true, 0, "20260516120042"],
  ["/sd/gcodes/Examples", true, 0, "20260516120042"],
  ["/sd/gcodes/.lz", true, 0, "20260529083546"],
  ["/sd/gcodes/goto-pack-pos-z1.nc", false, 54, "20260529165326"],
  ["/sd/gcodes/TopClamp.nc", false, 214495, "20260602104532"],
  ["/sd/gcodes/menorah-setup1-dish-hole.nc", false, 2695291, "20261129022240"],
  ["/sd/gcodes/menorah-setup2-probe.nc", false, 1319, "20261129203802"],
  ["/sd/gcodes/menorah-setup2-v3.nc", false, 480385, "20261129205452"],
  ["/sd/gcodes/Examples/circle.nc", false, 1842, "20260516120042"],
  ["/sd/gcodes/Examples/facing.nc", false, 5310, "20260516120042"],
];

const parentOf = (p: string): string => p.slice(0, Math.max(0, p.lastIndexOf("/"))) || "/";
const nameOf = (p: string): string => p.slice(p.lastIndexOf("/") + 1);
const stamp = (): string => new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
/** inverse of protocol escapePath */
const unescapePath = (p: string): string =>
  p.replace(/\x01/g, " ").replace(/\x02/g, "?").replace(/\x03/g, "&").replace(/\x04/g, "!").replace(/\x05/g, "~");

interface UploadState {
  path: string;
  md5: string;
  count: number;
  size: number;
  next: number;
  chunks: Uint8Array[];
}

interface Job {
  path: string;
  totalLines: number;
  /** fractional lines played */
  played: number;
  elapsedMs: number;
}

const enc = new TextEncoder();
const dec = new TextDecoder();
const f4 = (n: number) => (Math.abs(n) < 5e-5 ? 0 : n).toFixed(4);

interface Client {
  sock: net.Socket;
  decoder: FrameDecoder;
  upload?: UploadState | undefined;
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
  private sd = new Map<string, SdEntry>();
  private job: Job | undefined;
  private corruptNext = false;
  /** number of B6 resend requests sent so far (fault injection / tests) */
  uploadRetries = 0;

  constructor(options: FakeZ1Options = {}) {
    this.opts = {
      tcpPort: options.tcpPort ?? 2222,
      host: options.host ?? "127.0.0.1",
      name: options.name ?? "FakeZ1",
      maxClients: options.maxClients ?? 1,
      speedMmPerSec: options.speedMmPerSec ?? 50,
      playDurationMs: options.playDurationMs ?? 3000,
      discovery: options.discovery,
      log: options.log,
    };
  }

  /** Contents of a file on the in-memory SD, or undefined (seeded files have no content). */
  readFile(path: string): Uint8Array | undefined {
    return this.sd.get(path)?.data;
  }
  /** Make the next upload data block fail once, so the fake asks for a B6 resend. */
  corruptNextUploadBlock(): void {
    this.corruptNext = true;
  }

  async start(): Promise<{ tcpPort: number }> {
    for (const [p, dir, size, date] of SEED) this.sd.set(p, { dir, size, date, data: undefined });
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
        else if (f.type >= FrameType.FileStart && f.type <= FrameType.FileRetry) this.onFileFrame(client, f);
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
        this.job = undefined;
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
    const j = this.job;
    const p = j ? `|P:${Math.floor(j.played)},${Math.floor((j.played / j.totalLines) * 100)},${Math.floor(j.elapsedMs / 1000)}` : "";
    return (
      `<${this.state}|MPos:${f4(m.x)},${f4(m.y)},${f4(m.z)},0.0000,0.0000` +
      `|WPos:${f4(w.x)},${f4(w.y)},${f4(w.z)},0.0000,0.0000` +
      `|F:${moving ? this.feed.toFixed(1) : "0.0"},${this.feed.toFixed(1)},100.0` +
      `|S:${this.spindleRpm.toFixed(1)},12000.0,100.0,0,40.3,29.0,1,1,0,0` +
      `|T:${this.tool},${this.tlo.toFixed(3)},2|L:0, 0, 0, 0.0,100.0${h}${p}|C:3,1,0,${this.absolute ? 1 : 0}|E:0,0,0,0,0>\n`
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
    if (lc === "play") return this.cmdPlay(args);
    if (lc === "suspend") {
      if (this.job && this.state === "Run") this.state = "Pause";
      return;
    }
    if (lc === "resume") {
      if (this.job && this.state === "Pause") this.state = "Run";
      return;
    }
    if (lc === "abort") {
      this.job = undefined;
      if (this.state === "Run" || this.state === "Pause") this.state = "Idle";
      return;
    }
    if (lc === "rm") return this.cmdRm(args);
    if (lc === "mv") return this.cmdMv(args);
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
    const path = unescapePath(args.filter((a) => !a.startsWith("-"))[0] ?? "/sd/gcodes").replace(/\/+$/, "") || "/";
    if (!this.sd.get(path)?.dir) return this.broadcast(FrameType.LoadError, "Load directory error\r\n");
    let chunk = "";
    for (const [p, e] of this.sd) {
      if (parentOf(p) !== path) continue;
      const n = nameOf(p);
      const l = e.dir ? `${n}/ ${e.size} ${e.date}\r\n` : `${n}  ${e.size} ${e.date}\r\n`;
      if (chunk.length + l.length > 4000) {
        this.broadcast(FrameType.LoadInfo, chunk);
        chunk = "";
      }
      chunk += l;
    }
    if (chunk) this.broadcast(FrameType.LoadInfo, chunk);
    this.broadcast(FrameType.LoadFinish, "Load directory finished.\r\n");
  }

  private cmdRm(args: string[]): void {
    const path = unescapePath(args.filter((a) => !a.startsWith("-"))[0] ?? "");
    if (!this.sd.has(path)) return this.text("error:file not found\n");
    for (const p of [...this.sd.keys()]) if (p === path || p.startsWith(`${path}/`)) this.sd.delete(p);
  }

  private cmdMv(args: string[]): void {
    const [from, to] = args.filter((a) => !a.startsWith("-")).map(unescapePath);
    if (!from || !to || !this.sd.has(from) || this.sd.get(to)?.dir === false) return this.text("error:mv failed\n");
    if (!this.sd.get(parentOf(to))?.dir) return this.text("error:mv failed\n");
    for (const [p, e] of [...this.sd]) {
      if (p !== from && !p.startsWith(`${from}/`)) continue;
      this.sd.delete(p);
      this.sd.set(to + p.slice(from.length), e);
    }
  }

  // ---- job (play) ----
  private cmdPlay(args: string[]): void {
    const path = unescapePath(args.filter((a) => !a.startsWith("-"))[0] ?? "");
    // Real firmware silently ignores play unless homed (and idle).
    if (!this.homed || this.state !== "Idle") return;
    const f = this.sd.get(path);
    if (!f || f.dir) return this.text("error:File not found\n");
    const lines = f.data ? f.data.reduce((n, b) => (b === 10 ? n + 1 : n), 0) || 1 : Math.max(1, Math.round(f.size / 25));
    this.job = { path, totalLines: lines, played: 0, elapsedMs: 0 };
    this.state = "Run";
  }

  private stepJob(dtMs: number): void {
    const j = this.job;
    if (!j || this.state !== "Run") return;
    j.elapsedMs += dtMs;
    j.played = Math.min(j.totalLines, (j.elapsedMs / this.opts.playDurationMs) * j.totalLines);
    if (j.elapsedMs >= this.opts.playDurationMs) {
      this.job = undefined;
      this.state = "Idle";
    }
  }

  // ---- file transfer (host -> machine upload) ----
  private send(c: Client, type: number, payload: Uint8Array | string = new Uint8Array()): void {
    if (Date.now() < this.silentUntil || c.sock.destroyed) return;
    c.sock.write(Buffer.from(encodeFrame(type, typeof payload === "string" ? enc.encode(payload) : payload)));
  }

  private onFileFrame(c: Client, f: Frame): void {
    switch (f.type) {
      case FrameType.FileStart: {
        const m = /^upload\s+(\S+)/.exec(dec.decode(f.payload));
        if (!m) return this.send(c, FrameType.FileCancel, "Error: unsupported transfer\n");
        const path = unescapePath(m[1]!);
        if (this.state === "Run" || this.state === "Pause" || this.state === "Home" || this.job || [...this.clients].some((o) => o !== c && o.upload)) {
          return this.send(c, FrameType.Busy, "busy\n");
        }
        if (!this.sd.get(parentOf(path))?.dir || this.sd.get(path)?.dir) return this.send(c, FrameType.FileCancel, "Error: can't open file\n");
        c.upload = { path, md5: "", count: 0, size: 0, next: 1, chunks: [] };
        return;
      }
      case FrameType.FileMd5: {
        const u = c.upload;
        if (!u) return;
        u.md5 = dec.decode(f.payload).trim();
        const cur = this.sd.get(u.path);
        if (cur?.data && createHash("md5").update(cur.data).digest("hex") === u.md5) {
          c.upload = undefined;
          return this.send(c, FrameType.FileCancel, "ok");
        }
        return this.send(c, FrameType.FileView);
      }
      case FrameType.FileView: {
        const u = c.upload;
        if (!u || f.payload.length < 6) return;
        const v = new DataView(f.payload.buffer, f.payload.byteOffset, f.payload.length);
        u.count = v.getUint32(0, false);
        u.next = 1;
        return this.requestBlock(c, u);
      }
      case FrameType.FileData: {
        const u = c.upload;
        if (!u || f.payload.length < 4) return;
        const seq = new DataView(f.payload.buffer, f.payload.byteOffset, 4).getUint32(0, false);
        if (seq !== u.next) return this.send(c, FrameType.FileRetry, "Error: bad sequence!retry...");
        if (this.corruptNext) {
          this.corruptNext = false;
          this.uploadRetries += 1;
          return this.send(c, FrameType.FileRetry, "Error: File Write error!retry...");
        }
        u.chunks.push(f.payload.slice(4));
        u.next += 1;
        if (u.next <= u.count) return this.requestBlock(c, u);
        const total = u.chunks.reduce((n, b) => n + b.length, 0);
        const data = new Uint8Array(total);
        let off = 0;
        for (const b of u.chunks) {
          data.set(b, off);
          off += b.length;
        }
        c.upload = undefined;
        if (createHash("md5").update(data).digest("hex") !== u.md5) return this.send(c, FrameType.FileCancel, "Error: md5 mismatch\n");
        this.sd.set(u.path, { dir: false, size: total, date: stamp(), data });
        this.send(c, FrameType.FileEnd, "ok\r\n");
        return this.send(c, FrameType.Text, `Info: upload success: ${u.path}.\r\n`);
      }
      case FrameType.FileCancel:
        c.upload = undefined;
        return;
    }
  }

  private requestBlock(c: Client, u: UploadState): void {
    const p = new Uint8Array(4);
    new DataView(p.buffer).setUint32(0, u.next, false);
    this.send(c, FrameType.FileData, p);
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
    this.stepJob(dt * 1000);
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
