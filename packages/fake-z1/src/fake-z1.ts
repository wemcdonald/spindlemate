/**
 * Simulator of the Makera Z1 network interface (TCP framed protocol + UDP discovery).
 *
 * Coordinate convention: machine coordinates (MPos) are negative away from the home
 * position, which is 0,0,0 (Smoothie/Carvera style). Travel limits:
 *   X [-206, -1]  Y [-206, -1]  Z [-102, -1] (Z1 soft limits from firmware; home at -1,-1,-1)   (A/B axes are reported but fixed)
 * WPos = MPos - wco - TLO (Z), where wco is the active WCS offset (set via `G10 L20 P0`).
 * Motion always runs at `speedMmPerSec`; F words are recorded and reported only.
 *
 * Tool state follows MakeraZ1Firmware (research/tool-state.md): active tool, TLO, TOOLMZ (setter
 * reading of the measured tool) and REFMZ (reference tool's setter reading). `M491` measures the
 * active tool (TOOLMZ := its setter Z, TLO := TOOLMZ - REFMZ when REFMZ < 0). Any `G10 L2/L20` with
 * a Z word re-bases REFMZ := TOOLMZ and clears TLO first (Robot.cpp:576-579), so `G10 L2 Z` makes the
 * readout jump by the old TLO. `G10 L20 Pn` for a non-active n is computed from the active WCS (adds
 * to slot n). `M6 Tn` with Tn already active is a no-op (ATCHandler.cpp:2042).
 */
import net from "node:net";
import dgram from "node:dgram";
import { createHash } from "node:crypto";
import { FrameDecoder, FrameType, encodeFrame, type Frame } from "@mc/protocol";

/**
 * Simulated stock for probing, in machine coordinates. The stock is the box
 * xMin..xMax, yMin..yMax, z <= z (top surface); an undefined bound is unbounded and with no
 * bound at all nothing is ever touched. The probe is "triggered" while inside the box.
 */
export interface ProbeSurfaces {
  z?: number | undefined;
  xMin?: number | undefined;
  xMax?: number | undefined;
  yMin?: number | undefined;
  yMax?: number | undefined;
}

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
  /** contact geometry for G38.x; default: nothing to touch (probing always misses) */
  probeSurfaces?: ProbeSurfaces | undefined;
  /** Active tool at power-up. Default 1 (a cutter); 9999 = 3D probe, 0 = wired probe. */
  tool?: number;
  /** Machine Z where each tool touches the tool setter (TOOLMZ after M491). Default -60 - tool * 0.5. */
  toolLengths?: Record<number, number> | undefined;
  /** Result of the probe signal check (M492.3, and the check at the end of M491 / M6 for probe tools). Default true. */
  probeAlive?: boolean;
  /**
   * Rotary (4th axis). `aHome` is FuncSetting bit 0 in the status `C:` field and `model` (default
   * true, like Will's Z1). `config` overrides the `config-get` values (defaults: configZ1.default).
   */
  rotary?: { aHome?: boolean; config?: Record<string, string> } | undefined;
}

/** `coordinate.*` values from MakeraZ1Firmware configZ1.default:405-417. */
export const DEFAULT_FAKE_CONFIG: Readonly<Record<string, string>> = {
  "coordinate.anchor1_x": "-192.4",
  "coordinate.anchor1_y": "-194.3",
  "coordinate.anchor_width": "15.0",
  "coordinate.rotation_offset_x": "12.0",
  "coordinate.rotation_offset_y": "85.5",
  "coordinate.rotation_offset_z": "23.0",
  // the go-to positions (M496.x); configZ1.default carries Carvera-like values for these
  "coordinate.clearance_x": "-11.6",
  "coordinate.clearance_y": "-14.6",
  "coordinate.clearance_z": "-1.0",
  "coordinate.anchor2_offset_x": "90.0",
  "coordinate.anchor2_offset_y": "45.5",
  // the ESP32 mainboard's camera sizes (not in configZ1.default; present on Will's Z1)
  "mainboard.video_stream_framesize": "11",
  "mainboard.video_rec_framesize": "11",
};

export const LIMITS = {
  x: [-206, -1],
  y: [-206, -1],
  z: [-102, -1],
} as const;

const TICK_MS = 20;
const JOG_TIMEOUT_MS = 1000;
const EPS = 1e-6;

type Vec = { x: number; y: number; z: number };
type Motion =
  | { kind: "move"; target: Vec }
  | { kind: "home"; target: Vec }
  | { kind: "jog"; dir: Vec; lastKeepalive: number }
  | { kind: "probe"; target: Vec; sub: number };

/** G54..G59, G59.1..G59.3 (MAX_WCS = 9 in firmware Robot.h:27) */
export const WCS_NAMES = ["G54", "G55", "G56", "G57", "G58", "G59", "G59.1", "G59.2", "G59.3"] as const;
type Wcs = { x: number; y: number; z: number; a: number; b: number };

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
  /** `M6 Tn` lines in the file (1-based line, tool), in order: the job stops in Tool at each. */
  toolChanges: { line: number; tool: number }[];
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
  readonly opts: Required<Omit<FakeZ1Options, "discovery" | "log" | "probeSurfaces" | "tool" | "toolLengths" | "probeAlive" | "rotary">> & Pick<FakeZ1Options, "discovery" | "log">;
  state: SimState = "Idle";
  homed = false;
  mpos: Vec = { x: -10, y: -10, z: -10 };
  /** Queued $J step targets (machine coords) behind the current move. */
  private jogQueue: Vec[] = [];
  /** Lines received, for tests. */
  readonly received: string[] = [];
  /** A axis, degrees (machine). Moves instantly. */
  a = 0;
  /** FuncSetting bit 0 (A homing enabled). */
  aHome: boolean;
  /** `config-get` values. */
  config: Record<string, string>;
  /** stored WCS offsets (machine coords of each work origin), index 0 = G54 */
  wcs: Wcs[] = WCS_NAMES.map(() => ({ x: 0, y: 0, z: 0, a: 0, b: 0 }));
  curWcs = 0;
  /** offset of the active WCS (WPos = MPos - wco) */
  get wco(): Wcs {
    return this.wcs[this.curWcs]!;
  }
  probeSurfaces: ProbeSurfaces;
  /** last probe result, as `$#` reports it ([PRB:x,y,z:s]) */
  lastProbe: { x: number; y: number; z: number; ok: boolean } = { x: 0, y: 0, z: 0, ok: false };
  private m400Waiters: Array<() => void> = [];
  feed = 2000;
  spindleRpm = 0;
  tool: number;
  /** tool the machine is waiting for (state Tool), as the status T field's third value */
  targetTool = -1;
  tlo = 0;
  /** setter Z of the last measured tool (firmware cur_tool_mz / EEPROM TOOLMZ) */
  toolMz = 0;
  /** setter Z of the reference tool (firmware ref_tool_mz / EEPROM REFMZ); 0 = never set */
  refMz = 0;
  toolLengths: Record<number, number>;
  probeAlive: boolean;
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
  /** every realtime byte received, in order (tests: Stop/Hold reached the machine) */
  realtimeSeen: number[] = [];
  /** delay before requesting each upload block (tests: keep an upload in progress) */
  uploadBlockDelayMs = 0;

  constructor(options: FakeZ1Options = {}) {
    this.probeSurfaces = { ...(options.probeSurfaces ?? {}) };
    this.tool = options.tool ?? 1;
    this.toolLengths = { ...(options.toolLengths ?? {}) };
    this.probeAlive = options.probeAlive ?? true;
    this.aHome = options.rotary?.aHome ?? true;
    this.config = { ...DEFAULT_FAKE_CONFIG, ...(options.rotary?.config ?? {}) };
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
    this.jogQueue = [];
    this.pendingOk = [];
    this.haltReason = code;
    this.state = "Alarm";
    this.flushM400();
  }
  private flushM400(): void {
    const w = this.m400Waiters;
    this.m400Waiters = [];
    for (const f of w) f();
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
    if (b !== 0x3f && b !== 0x1a) this.realtimeSeen.push(b);
    switch (b) {
      case 0x3f: // ?
        this.broadcast(FrameType.Status, this.statusLine());
        break;
      case 0x21: // !
        if (this.state === "Run") this.state = "Hold";
        break;
      case 0x7e: // ~
        if (this.state === "Hold") this.state = this.motion || this.job ? "Run" : "Idle";
        break;
      case 0x18: // soft reset
        this.motion = undefined;
        this.jogQueue = [];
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
    const w = { x: m.x - this.wco.x, y: m.y - this.wco.y, z: m.z - this.wco.z - this.tlo };
    const wa = this.a - this.wco.a;
    const moving = this.motion !== undefined && this.state !== "Hold";
    const h = this.state === "Alarm" ? `|H:${this.haltReason}` : "";
    const j = this.job;
    const p = j ? `|P:${Math.floor(j.played)},${Math.floor((j.played / j.totalLines) * 100)},${Math.floor(j.elapsedMs / 1000)}` : "";
    return (
      `<${this.state}|MPos:${f4(m.x)},${f4(m.y)},${f4(m.z)},${f4(this.a)},0.0000` +
      `|WPos:${f4(w.x)},${f4(w.y)},${f4(w.z)},${f4(wa)},0.0000` +
      `|F:${moving ? this.feed.toFixed(1) : "0.0"},${this.feed.toFixed(1)},100.0` +
      `|S:${this.spindleRpm.toFixed(1)},12000.0,100.0,0,40.3,29.0,1,1,0,0` +
      `|T:${this.tool},${this.tlo.toFixed(3)},${this.targetTool}|L:0, 0, 0, 0.0,100.0${h}${p}|C:3,${this.funcSetting},0,${this.absolute ? 1 : 0}|E:0,0,0,0,0>\n`
    );
  }

  /** FuncSetting: bit 0 A homing (no ATC on the Z1). */
  get funcSetting(): number {
    return this.aHome ? 1 : 0;
  }

  /** `config-get [source] key` (Configurator.cpp:30-60): `sd: key is set to v` / `cached: key is not in config`. */
  private cmdConfigGet(args: string[]): void {
    const [a, b] = args;
    if (a === undefined) return this.text("error:config-get needs a key\n");
    const source = b === undefined ? "cached" : a;
    const key = b ?? a;
    const v = this.config[key];
    this.text(v === undefined ? `${source}: ${key} is not in config\r\n` : `${source}: ${key} is set to ${v}\r\n`);
  }

  /** `config-set sd key value` (Configurator.cpp config_set_command): writes config.txt. */
  private cmdConfigSet(args: string[]): void {
    const [source, key, value] = args;
    if (source !== "sd" || key === undefined || value === undefined) return this.text("error:usage: config-set sd key value\n");
    this.config[key] = value;
    this.text(`sd: ${key} has been set to ${value}\r\n`);
  }

  /** config.txt as the machine would print it: the keys config-get knows, one per line. */
  private configText(): string {
    return ["# fake-z1 config.txt", "user_setting_start true", ...Object.entries(this.config).map(([k, v]) => `${k} ${v}`)].join("\n");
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
    this.received.push(line);
    if (this.received.length > 5000) this.received.splice(0, 1000);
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
    if (lc === "config-get") return this.cmdConfigGet(args);
    if (lc === "config-set") return this.cmdConfigSet(args);
    if (lc === "model") return this.text(`model = Z1, 3, ${this.funcSetting}, 0, ${this.state === "Alarm" ? "Alarm" : "Tool"}\n`);
    if (lc === "sn-get") return this.text("sn = Z1012601H012189\n");
    if (lc === "ftype") return this.text("ftype = nc\r\n");
    if (lc === "diagnose") return this.broadcast(FrameType.Diagnose, this.diagnose());
    if (lc === "ls") return this.cmdLs(args);
    if (lc === "cat") return this.cmdCat(args);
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
      if (this.state === "Tool") this.targetTool = -1;
      if (this.state === "Run" || this.state === "Pause" || this.state === "Tool") this.state = "Idle";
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
    if (cmd === "$#") return this.cmdOffsets();
    if (/^M400$/i.test(cmd)) {
      // reply only once queued motion has finished (firmware: wait_for_idle, then ok)
      if (this.motion === undefined || this.state === "Alarm") return this.text("ok\n");
      this.m400Waiters.push(() => this.text("ok\n"));
      return;
    }
    if (cmd === "$G") return this.text(`[G0 ${WCS_NAMES[this.curWcs]} G17 G21 ${this.absolute ? "G90" : "G91"} G94 M0 M5 M9 T${this.tool} F${this.feed} S${this.spindleRpm}]\nok\n`);
    if (/^(T-?\d+\s*)?M\d/i.test(line) || /^T-?\d+$/i.test(line)) return this.cmdMLine(line);
    if (/^G/i.test(cmd) || parts.some((p) => /^G0?[01]$/i.test(p))) return this.cmdGLine(line);
    this.text(`error:Unsupported command - ${line}\n`);
  }

  private cmdHome(): void {
    this.homed = false; // firmware clears the homed flags when a homing cycle starts
    this.motion = { kind: "home", target: { x: -1, y: -1, z: -1 } };
    this.state = "Home";
    this.haltReason = 0;
    this.pendingOk.push(() => this.text("ok\n"));
  }

  /**
   * `$#` reply, in the firmware's grblDP_command format (SimpleShell.cpp:1414): nine WCS lines
   * (5 values, 4 dp), G28, G30, G92, `[TL0:z]` (sic) and the last probe, then `ok`.
   */
  private cmdOffsets(): void {
    const v5 = (o: Wcs) => `${f4(o.x)},${f4(o.y)},${f4(o.z)},${f4(o.a)},${f4(o.b)}`;
    const lines = WCS_NAMES.map((n, i) => `[${n}:${v5(this.wcs[i]!)}]`);
    lines.push("[G28:0.0000,0.0000,0.0000]", "[G30:0.0000,0.0000,0.0000]", `[G92:${v5({ x: 0, y: 0, z: 0, a: 0, b: 0 })}]`);
    lines.push(`[TL0:${f4(this.tlo)}]`);
    const p = this.lastProbe;
    lines.push(`[PRB:${f4(p.x)},${f4(p.y)},${f4(p.z)}:${p.ok ? 1 : 0}]`);
    this.text(lines.join("\n") + "\nok\n");
  }

  /**
   * G10 L2/L20 Pn (Robot.cpp:568). P0 = current WCS. Without L2/L20 and P it is ignored.
   * A Z word first re-bases REFMZ to the current TOOLMZ and clears TLO (Robot.cpp:576-579).
   */
  private cmdG10(w: Record<string, number>): void {
    const l = w["L"];
    const pRaw = w["P"];
    if ((l === 2 || l === 20) && pRaw !== undefined) {
      const n = pRaw === 0 ? this.curWcs : pRaw - 1;
      const o = this.wcs[n];
      if (o) {
        if (w["Z"] !== undefined) {
          this.refMz = this.toolMz;
          this.tlo = 0;
        }
        if (l === 20) {
          // offset -= value - current WPos (computed in the *current* WCS, like the firmware)
          for (const k of ["x", "y", "z"] as const) {
            const v = w[k.toUpperCase()];
            if (v !== undefined) o[k] -= v - (this.mpos[k] - this.wco[k] - (k === "z" ? this.tlo : 0));
          }
          for (const k of ["a", "b"] as const) {
            const v = w[k.toUpperCase()];
            if (v !== undefined) o[k] -= v - 0; // A/B are fixed at 0 in the fake
          }
        } else {
          for (const k of ["x", "y", "z", "a", "b"] as const) {
            const v = w[k.toUpperCase()];
            if (v !== undefined) o[k] = v;
          }
        }
      }
    }
    this.text("ok\n");
  }

  /** Setter Z (TOOLMZ) for a tool: configured, else a made-up per-tool length. */
  private setterZ(tool: number): number {
    return this.toolLengths[tool] ?? -60 - tool * 0.5;
  }

  /** M491 / end of M6: measure the active tool on the setter (ATCHandler.cpp:229-309, set_tool_offset :1929). */
  private calibrate(): boolean {
    this.toolMz = this.setterZ(this.tool);
    if (this.refMz < 0) this.tlo = this.toolMz - this.refMz;
    if ((this.tool === 0 || this.tool === 9999) && !this.probeAlive) {
      this.probeDead();
      return false;
    }
    return true;
  }

  private probeDead(): void {
    this.text("ERROR: Probe dead or not set, please charge or set first!\n");
    this.raiseAlarm(12);
  }

  /** M-code lines the tool-state model cares about (M6, M490.x, M491, M492.3, M493.2, M498, T words). */
  private cmdMLine(line: string): void {
    const toks = line.toUpperCase().replace(/\([^)]*\)/g, "").replace(/;.*$/, "").match(/[A-Z]-?\d*\.?\d*/g) ?? [];
    const ms: string[] = [];
    let t: number | undefined;
    for (const k of toks) {
      if (k[0] === "M") ms.push(k.slice(1).replace(/^0+(?=\d)/, ""));
      else if (k[0] === "T" && k.length > 1) t = Number(k.slice(1));
    }
    if (ms.length === 0) return this.text("ok\n"); // T word alone: selects the next tool only
    const m = ms[0]!;
    if (this.state === "Alarm" && m !== "498") return this.text("error:Alarm lock\n");
    switch (m) {
      case "6": {
        if (t === undefined) return this.text("ok\n"); // firmware acts on M6 only with T on the line
        if (t === this.tool) return this.text("ok\n"); // already in: nothing happens (ATCHandler.cpp:2042)
        this.text(`Please change the tool to: T${t}\r\n`);
        this.targetTool = t;
        this.tool = -1; // fill_change_scripts: M493.2 T-1 until calibrated
        this.state = "Tool";
        return this.text("ok\n");
      }
      case "490.1":
        return this.text("ok\n");
      case "490.2": {
        if (this.state === "Tool") {
          this.state = this.job ? "Run" : "Idle";
          this.tool = this.targetTool;
          this.targetTool = -1;
          this.calibrate();
        }
        return this.text("ok\n");
      }
      case "491":
        if (this.homed) this.calibrate();
        return this.text("ok\n");
      case "492.3":
        if (!this.probeAlive) this.probeDead();
        return this.text("ok\n");
      case "493.2":
        if (t === undefined) {
          this.text("ERROR: No tool was set!\n");
          this.raiseAlarm(7);
          return this.text("ok\n");
        }
        this.tool = t;
        return this.text("ok\n");
      case "496.1":
      case "496.2":
      case "496.3":
      case "496.4":
        return this.cmdGoto(m);
      case "498":
        return this.text(
          [
            `EEPRROM Data: TOOL:${this.tool}`,
            `EEPRROM Data: TLO:${this.tlo.toFixed(3)}`,
            `EEPRROM Data: TOOLMZ:${this.toolMz.toFixed(3)}`,
            `EEPRROM Data: REFMZ:${this.refMz.toFixed(3)}`,
            `EEPRROM Data: G54: ${this.wcs[0]!.x.toFixed(3)}, ${this.wcs[0]!.y.toFixed(3)}, ${this.wcs[0]!.z.toFixed(3)}`,
          ].join("\n") + "\nok\n",
        );
      default:
        return this.text(`error:Unsupported command - ${line}\n`);
    }
  }

  /**
   * M496.1-.4 (ATCHandler.cpp, goto_position): Z up to the clearance height, then clearance /
   * work X0 Y0 / anchor 1 / anchor 2. The fake ignores the 4th-axis Y-then-X order and A.
   */
  private cmdGoto(m: string): void {
    if (this.state === "Alarm") return this.text("error:Alarm lock\n");
    const c = (k: string, d: number): number => {
      const v = Number(this.config[`coordinate.${k}`]);
      return Number.isFinite(v) ? v : d;
    };
    const up = { ...this.mpos, z: c("clearance_z", -1) };
    const ax = c("anchor1_x", -192.4), ay = c("anchor1_y", -194.3);
    const dest =
      m === "496.1" ? { x: c("clearance_x", -75), y: c("clearance_y", -3) }
      : m === "496.2" ? { x: this.wco.x, y: this.wco.y }
      : m === "496.3" ? { x: ax, y: ay }
      : { x: ax + c("anchor2_offset_x", 90), y: ay + c("anchor2_offset_y", 45.5) };
    if (!this.beginMove(up, {})) return;
    this.jogQueue.push({ ...up, ...dest });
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
      else t[k] = v + this.wco[k] + (k === "z" ? this.tlo : 0);
    }
    return t;
  }

  private probeTriggered(p: Vec): boolean {
    const s = this.probeSurfaces;
    const bounds: Array<[number | undefined, number | undefined, number]> = [
      [s.xMin, s.xMax, p.x],
      [s.yMin, s.yMax, p.y],
      [undefined, s.z, p.z],
    ];
    let any = false;
    for (const [lo, hi, v] of bounds) {
      if (lo !== undefined) {
        any = true;
        if (v < lo - EPS) return false;
      }
      if (hi !== undefined) {
        any = true;
        if (v > hi + EPS) return false;
      }
    }
    return any;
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

  /**
   * One line of G-code: modal words (G90/G91, G20/G21, G54-G59.3 ...) are applied first, then
   * the motion (G0/G1, G38.x), G10 or nothing. G53 (machine coords) applies to this line only.
   * Tokens may be space-separated or run together (`G91G0Z5`).
   */
  private cmdGLine(line: string): void {
    const stripped = line.toUpperCase().replace(/\([^)]*\)/g, "").replace(/;.*$/, "");
    const toks = stripped.match(/[A-Z]-?\d*\.?\d*/g) ?? [];
    const w: Record<string, number> = {};
    const gs: string[] = [];
    for (const t of toks) {
      if (t[0] === "G") gs.push(t);
      else if (/^[A-Z]-?\d*\.?\d+$/.test(t)) w[t[0]!] = Number(t.slice(1));
    }
    let motion: "G0" | "G1" | undefined;
    let probe: number | undefined;
    let g10 = false;
    let machine = false;
    for (const g of gs) {
      if (g === "G90") this.absolute = true;
      else if (g === "G91") this.absolute = false;
      else if (g === "G53") machine = true;
      else if (g === "G10") g10 = true;
      else if (/^G0?[01]$/.test(g)) motion = g.endsWith("1") ? "G1" : "G0";
      else if (/^G38\.[2-5]$/.test(g)) probe = Number(g.slice(4));
      else if (/^G5[4-9]$/.test(g)) this.curWcs = Number(g.slice(1)) - 54;
      else if (/^G59\.[1-3]$/.test(g)) this.curWcs = 5 + Number(g.slice(4));
      else if (/^G(17|18|19|20|21|40|49|80|94)$/.test(g)) continue; // modal state we don't model
      else return this.text(`error:Unsupported command - ${line}\n`);
    }
    if (g10) return this.cmdG10(w);
    if (probe !== undefined) return this.cmdProbe(probe, w);
    if (w["A"] !== undefined && motion !== undefined && this.state !== "Alarm") {
      // A turns instantly (the fake doesn't time rotary moves)
      this.a = !this.absolute ? this.a + w["A"] : machine ? w["A"] : w["A"] + this.wco.a;
    }
    const hasAxes = ["X", "Y", "Z", "A"].some((k) => w[k] !== undefined);
    if (motion === undefined && !hasAxes) return this.text("ok\n"); // pure modal line
    const cur = this.motion;
    if (cur?.kind === "move" && this.state !== "Alarm") {
      // the planner queues motion: this line runs after the moves before it, from where they end
      const save = this.mpos;
      this.mpos = { ...(this.jogQueue.at(-1) ?? cur.target) };
      const t = this.target(w, !this.absolute, machine);
      this.mpos = save;
      if (this.outOfLimits(t)) {
        this.raiseAlarm(10);
        this.text("ALARM:10\n");
        return;
      }
      if (w["F"] !== undefined && w["F"] > 0) this.feed = w["F"];
      this.jogQueue.push(t);
      return this.text("ok\n");
    }
    if (this.beginMove(this.target(w, !this.absolute, machine), w)) this.text("ok\n");
  }

  /**
   * G38.2/.3 probe toward, .4/.5 probe away (firmware ZProbe.cpp:~440 probe_XYZ). X/Y/Z are
   * always a relative distance. Output `[PRB:x,y,z:flag]` (machine coords). .2/.4 with no contact
   * raise alarm 3; the probe already being in the wrong state at the start also raises alarm 3.
   */
  private cmdProbe(sub: number, w: Record<string, number>): void {
    if (this.state === "Alarm") return this.text("error:Alarm lock\n");
    const d = { x: w["X"] ?? 0, y: w["Y"] ?? 0, z: w["Z"] ?? 0 };
    if (d.x === 0 && d.y === 0 && d.z === 0) {
      return this.text("error:at least one of X Y or Z must be specified, and be > or < 0\n");
    }
    if (w["F"] !== undefined && w["F"] > 0) this.feed = w["F"];
    const away = sub === 4 || sub === 5;
    if (this.probeTriggered(this.mpos) !== away) {
      this.text("Error:ZProbe triggered before move, aborting command.\n");
      this.raiseAlarm(3);
      return;
    }
    const target = { x: this.mpos.x + d.x, y: this.mpos.y + d.y, z: this.mpos.z + d.z };
    for (const k of ["x", "y", "z"] as const) target[k] = Math.min(LIMITS[k][1], Math.max(LIMITS[k][0], target[k]));
    this.motion = { kind: "probe", target, sub };
    if (this.state !== "Hold") this.state = "Run";
  }

  private finishProbe(sub: number, found: boolean): void {
    const p = { ...this.mpos };
    this.lastProbe = { x: p.x, y: p.y, z: p.z, ok: found };
    this.text(`[PRB:${p.x.toFixed(3)},${p.y.toFixed(3)},${p.z.toFixed(3)}:${found ? 1 : 0}]\n`);
    this.motion = undefined;
    this.state = "Idle";
    if (!found && (sub === 2 || sub === 4)) {
      this.text("ALARM: Probe fail\n");
      this.raiseAlarm(3);
      return;
    }
    this.text("ok\n");
    this.flushM400();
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
    // $J takes XYZABC (SimpleShell::jog); the fake turns A at once
    if (w["A"] !== undefined && this.state !== "Alarm") {
      this.a = relative ? this.a + w["A"] : w["A"];
      if (w["X"] === undefined && w["Y"] === undefined && w["Z"] === undefined) return;
    }
    // Stock firmware queues jogs in the planner: a $J sent while one is moving runs after it,
    // relative to where the queued motion ends.
    const m = this.motion;
    if (m?.kind === "move" && this.state !== "Alarm") {
      const from = this.jogQueue.at(-1) ?? m.target;
      const save = this.mpos;
      this.mpos = { ...from };
      const t = this.target(w, relative, up.includes("G53"));
      this.mpos = save;
      if (this.outOfLimits(t)) {
        this.raiseAlarm(10);
        this.text("ALARM:10\n");
        return;
      }
      if (w["F"] !== undefined && w["F"] > 0) this.feed = w["F"];
      this.jogQueue.push(t);
      return;
    }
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

  /** Tests: `cat` answers "File not found" for every file, as the Z1 on fw 1.0.12 does. */
  failCat = false;
  /** Send config.txt in two bursts this far apart (the real Z1 pauses mid-file). */
  configCatGapMs = 0;

  /** `cat file [limit] [-e]` (SimpleShell.cpp cat_command): the file's text, up to `limit` lines. */
  private cmdCat(args: string[]): void {
    const pos = args.filter((a) => !a.startsWith("-"));
    const path = unescapePath(pos[0] ?? "");
    const limit = pos[1] !== undefined ? Number(pos[1]) : -1;
    if (path === "/sd/config.txt" && !this.failCat) {
      const lines = this.configText().split("\n");
      if (this.configCatGapMs <= 0) return this.text(`${lines.join("\n")}\n`);
      const half = Math.ceil(lines.length / 2);
      this.text(`${lines.slice(0, half).join("\n")}\n`);
      setTimeout(() => this.text(`${lines.slice(half).join("\n")}\n`), this.configCatGapMs);
      return;
    }
    const f = this.sd.get(path);
    if (!f || f.dir || this.failCat) return this.text(`File not found: ${path}\r\n`);
    if (!f.data) return this.text(`; fake-z1 has no content for ${path}\n`);
    let lines = dec.decode(f.data).split("\n");
    if (limit > 0) lines = lines.slice(0, limit);
    this.text(`${lines.join("\n")}\n`);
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
    const toolChanges: { line: number; tool: number }[] = [];
    if (f.data) {
      dec.decode(f.data).split("\n").forEach((l, i) => {
        const m = /^\s*(?:N\d+\s*)?(?:T\s*(\d+)\s*M0*6(?![\d.])|M0*6\s*T\s*(\d+))/i.exec(l);
        if (m) toolChanges.push({ line: i + 1, tool: Number(m[1] ?? m[2]) });
      });
    }
    this.job = { path, totalLines: lines, played: 0, elapsedMs: 0, toolChanges };
    this.state = "Run";
  }

  private stepJob(dtMs: number): void {
    const j = this.job;
    if (!j || this.state !== "Run") return;
    j.elapsedMs += dtMs;
    j.played = Math.min(j.totalLines, (j.elapsedMs / this.opts.playDurationMs) * j.totalLines);
    const tc = j.toolChanges[0];
    if (tc && j.played >= tc.line) {
      j.toolChanges.shift();
      if (tc.tool !== this.tool) {
        // manual tool change mid-file: wait in Tool until M490.2 (or the front button)
        this.text(`Please change the tool to: T${tc.tool}\r\n`);
        this.targetTool = tc.tool;
        this.tool = -1;
        this.state = "Tool";
        return;
      }
    }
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
    if (this.uploadBlockDelayMs > 0) setTimeout(() => this.send(c, FrameType.FileData, p), this.uploadBlockDelayMs);
    else this.send(c, FrameType.FileData, p);
  }

  // ---- motion simulation ----
  private endMotion(): void {
    const next = this.jogQueue.shift();
    if (next && this.motion?.kind === "move" && this.state === "Run") {
      this.motion = { kind: "move", target: next };
      return;
    }
    this.jogQueue = [];
    this.motion = undefined;
    if (this.state === "Run" || this.state === "Home" || this.state === "Hold") this.state = "Idle";
    const ok = this.pendingOk;
    this.pendingOk = [];
    for (const f of ok) f();
    this.flushM400();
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
    if (m.kind === "probe") {
      // walk the segment in 0.01 mm increments so contact is found at the surface
      const away = m.sub === 4 || m.sub === 5;
      if (len <= EPS) return this.finishProbe(m.sub, false); // already at the travel limit
      let left = Math.min(dist, len);
      while (left > 0) {
        const s = Math.min(0.01, left);
        for (const k of ["x", "y", "z"] as const) this.mpos[k] += (d[k] / len) * s;
        left -= s;
        if (this.probeTriggered(this.mpos) === !away) return this.finishProbe(m.sub, true);
      }
      if (len <= dist) {
        this.mpos = { ...m.target };
        return this.finishProbe(m.sub, false);
      }
      return;
    }
    if (len <= dist) {
      this.mpos = { ...m.target };
      if (m.kind === "home") this.homed = true;
      return this.endMotion();
    }
    for (const k of ["x", "y", "z"] as const) this.mpos[k] += (d[k] / len) * dist;
  }
}
