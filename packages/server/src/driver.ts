import { createSocket, type Socket as UdpSocket } from "node:dgram";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  FrameDecoder,
  FrameType,
  READONLY_REALTIME,
  UploadSession,
  cancelFrame,
  escapePath,
  commandFrame,
  isReadOnlyCommand,
  parseDiagnose,
  parseDiscovery,
  parseKeyValue,
  parseOffsets,
  parseStatus,
  realtimeFrame,
  type ConnectionState,
  type Diagnose,
  type DiscoveryInfo,
  type Frame,
  type JogAxis,
  type MachineIdentity,
  type MachineStatus,
  type Offsets,
  type UploadResult,
} from "@mc/protocol";
import type { Transport, TransportFactory } from "./transport.js";

export type CommandSource = "ui" | "server" | "copilot" | "mcp";

export interface DriverOptions {
  /** Fixed machine host. If undefined, use UDP discovery. */
  host: string | undefined;
  port: number;
  transport: TransportFactory;
  readOnly: boolean;
  /** UDP port to listen on for discovery broadcasts; undefined disables discovery. */
  discoveryPort: number | undefined;
  pollMs: number;
  /** No status for this long -> "stale". */
  staleMs: number;
  /** No frames at all for this long -> drop and reconnect. Z1 is known to go silent ~15-17 s. */
  deadMs: number;
  /** After the last reply line, wait this long before treating a command as complete. */
  replyQuietMs: number;
  commandTimeoutMs: number;
}

export const DEFAULT_DRIVER_OPTIONS: Omit<DriverOptions, "transport"> = {
  host: undefined,
  port: 2222,
  readOnly: true,
  discoveryPort: 3333,
  pollMs: 200,
  staleMs: 1500,
  deadMs: 25000,
  replyQuietMs: 250,
  commandTimeoutMs: 5000,
};

export class ReadOnlyError extends Error {
  constructor(what: string) {
    super(`Refused in read-only mode: ${what}`);
  }
}

export interface DriverEvents {
  status: [MachineStatus];
  diagnose: [Diagnose];
  /** raw text from the machine, one line per event */
  text: [string];
  /** a line we sent */
  sent: [string, CommandSource];
  connection: [ConnectionState];
  discovered: [DiscoveryInfo];
  frame: [Frame];
  log: [string];
}

interface PendingCommand {
  line: string;
  source: CommandSource;
  expectReply: boolean;
  resolve: (lines: string[]) => void;
  reject: (e: Error) => void;
}

/** Machine gives up after 9 s of silence during a transfer. */
export const UPLOAD_INACTIVITY_MS = 9000;

interface ActiveUpload {
  session: UploadSession;
  onProgress: ((sent: number, total: number) => void) | undefined;
  resolve: (r: { skipped: boolean }) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout | undefined;
}

const REALTIME = { status: 0x3f, hold: 0x21, resume: 0x7e, reset: 0x18, jogStop: 0x19, jogKeepalive: 0x1a } as const;

const td = new TextDecoder();

/**
 * Owns the single connection to the Z1: discovery, connect/reconnect, status polling,
 * serialized command queue with reply collection, realtime bytes, read-only enforcement.
 */
export class MachineDriver extends EventEmitter<DriverEvents> {
  readonly opts: DriverOptions;
  private transport: Transport | undefined;
  private decoder = new FrameDecoder();
  private state: ConnectionState = "disconnected";
  private discoveredInfo: DiscoveryInfo | undefined;
  private udp: UdpSocket | undefined;
  private pollTimer: NodeJS.Timeout | undefined;
  private reconnectTimer: NodeJS.Timeout | undefined;
  private backoffMs = 1000;
  private lastStatusAt = 0;
  private lastFrameAt = 0;
  private released = false;
  private stopped = false;
  private queue: PendingCommand[] = [];
  private active: { cmd: PendingCommand; lines: string[]; quietTimer: NodeJS.Timeout | undefined; timeout: NodeJS.Timeout } | undefined;
  private jogging = false;
  private uploadCtl: ActiveUpload | undefined;
  private uploadStarting = false;
  lastStatus: MachineStatus | undefined;
  lastDiagnose: Diagnose | undefined;
  identity: MachineIdentity | undefined;
  /**
   * Whether the machine has been homed since power-up. The Z1 firmware keeps this flag internally
   * (Endstops.cpp `homed`) and exposes it nowhere (no status field, no query), so this is inferred:
   * undefined after connecting (unknown), true after we observe a homing cycle (state Home) finish
   * without an alarm, false when a homing cycle starts or alarm 2 (homing fail) / 15 (not homed) shows.
   */
  homed: boolean | undefined;
  private homeRequested = false;
  private homingSeen = false;

  constructor(opts: DriverOptions) {
    super();
    this.opts = opts;
  }

  get connection(): ConnectionState {
    return this.state;
  }
  get discovered(): DiscoveryInfo | undefined {
    return this.discoveredInfo;
  }
  get host(): string | undefined {
    return this.opts.host ?? this.discoveredInfo?.ip;
  }
  /** When the last status report arrived (ms epoch); undefined before the first one. */
  get statusAt(): number | undefined {
    return this.lastStatusAt > 0 ? this.lastStatusAt : undefined;
  }
  /** A file upload holds the wire (status polling and the command queue are paused). */
  get uploading(): boolean {
    return this.uploadCtl !== undefined || this.uploadStarting;
  }

  start(): void {
    this.stopped = false;
    if (this.opts.discoveryPort !== undefined) this.startDiscovery(this.opts.discoveryPort);
    void this.connect();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.reconnectTimer);
    this.udp?.close();
    this.udp = undefined;
    this.teardown("stopped");
  }

  /** Disconnect and stay disconnected (lets Makera Studio take the machine). */
  release(): void {
    this.released = true;
    clearTimeout(this.reconnectTimer);
    this.teardown("released");
    this.setState("released");
  }

  reconnect(): void {
    this.released = false;
    this.backoffMs = 1000;
    clearTimeout(this.reconnectTimer);
    this.teardown("reconnect requested");
    void this.connect();
  }

  // ---------- commands ----------

  /** Queue a command line; resolves with reply lines. */
  command(line: string, source: CommandSource, opts: { expectReply?: boolean } = {}): Promise<string[]> {
    const t = line.trim();
    if (!t) return Promise.resolve([]);
    if (this.opts.readOnly && !isReadOnlyCommand(t)) return Promise.reject(new ReadOnlyError(t));
    if (this.state !== "connected" && this.state !== "stale") return Promise.reject(new Error(`Machine not connected (${this.state})`));
    return new Promise((resolve, reject) => {
      this.queue.push({ line: t, source, expectReply: opts.expectReply ?? true, resolve, reject });
      this.pump();
    });
  }

  realtime(action: keyof typeof REALTIME, source: CommandSource): void {
    const byte = REALTIME[action];
    if (this.opts.readOnly && !READONLY_REALTIME.has(byte)) throw new ReadOnlyError(`realtime ${action}`);
    if (!this.transport) throw new Error("Machine not connected");
    if (action !== "status" && action !== "jogKeepalive") this.emit("sent", `<${action}>`, source);
    this.transport.write(realtimeFrame(byte));
  }

  /** Start the loaded job (`play`). Silently ignored by firmware unless homed and idle. */
  async play(path: string, source: CommandSource = "ui"): Promise<void> {
    await this.command(`play ${escapePath(path)}`, source, { expectReply: false });
  }
  async pauseJob(source: CommandSource = "ui"): Promise<void> {
    await this.command("suspend", source, { expectReply: false });
  }
  async resumeJob(source: CommandSource = "ui"): Promise<void> {
    await this.command("resume", source, { expectReply: false });
  }
  async abortJob(source: CommandSource = "ui"): Promise<void> {
    await this.command("abort", source, { expectReply: false });
  }

  /**
   * Upload a file to the machine's SD card (uncompressed, Z1 framed B0-B6 protocol).
   * Pauses status polling and the command queue for the duration. Not allowed read-only.
   * Resolves `skipped: true` when the machine already has a file with the same MD5.
   */
  async upload(
    remotePath: string,
    bytes: Uint8Array,
    onProgress?: (sent: number, total: number) => void,
  ): Promise<{ skipped: boolean }> {
    if (this.opts.readOnly) throw new ReadOnlyError(`upload ${remotePath}`);
    if (this.uploadCtl || this.uploadStarting) throw new Error("Another upload is already in progress");
    if (this.state !== "connected" && this.state !== "stale") throw new Error(`Machine not connected (${this.state})`);
    const session = new UploadSession({ remotePath, data: bytes, md5: createHash("md5").update(bytes).digest("hex") });
    this.uploadStarting = true;
    try {
      // let an in-flight command finish, and block new ones, before taking the wire
      const end = Date.now() + this.opts.commandTimeoutMs + 1000;
      while (this.active && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
      if (!this.transport) throw new Error("Machine not connected");
      return await new Promise<{ skipped: boolean }>((resolve, reject) => {
        const ctl: ActiveUpload = { session, onProgress, resolve, reject, timer: undefined };
        this.uploadCtl = ctl;
        this.stopPolling();
        this.emit("sent", `upload ${remotePath} (${bytes.length} bytes)`, "ui");
        this.armUploadTimer(ctl);
        for (const b of session.start()) this.transport!.write(b);
      });
    } finally {
      this.uploadStarting = false;
    }
  }

  private armUploadTimer(ctl: ActiveUpload): void {
    clearTimeout(ctl.timer);
    ctl.timer = setTimeout(() => this.endUpload(ctl, undefined, "upload timed out (no answer from machine)"), UPLOAD_INACTIVITY_MS);
  }

  private endUpload(ctl: ActiveUpload, ok: { skipped: boolean } | undefined, error: string | undefined): void {
    if (this.uploadCtl !== ctl) return;
    clearTimeout(ctl.timer);
    this.uploadCtl = undefined;
    if (error !== undefined) {
      try {
        this.transport?.write(cancelFrame()); // free the machine's transfer slot
      } catch {
        /* connection gone */
      }
    }
    if (this.transport) {
      this.lastFrameAt = Date.now();
      this.startPolling();
    }
    if (error !== undefined) ctl.reject(new Error(error));
    else ctl.resolve(ok ?? { skipped: false });
    this.pump();
  }

  private applyUpload(ctl: ActiveUpload, r: UploadResult): void {
    for (const b of r.send) this.transport?.write(b);
    if (r.progress) ctl.onProgress?.(r.progress.sent, r.progress.total);
    if (r.error !== undefined) return this.endUpload(ctl, undefined, r.error);
    if (r.done) return this.endUpload(ctl, { skipped: r.done.skipped }, undefined);
    if (r.send.length > 0) this.armUploadTimer(ctl);
  }

  async home(source: CommandSource): Promise<void> {
    await this.command("$H", source, { expectReply: false });
  }
  async unlock(source: CommandSource): Promise<void> {
    await this.command("$X", source, { expectReply: false });
  }

  /** Read the offset table (`$#`: G54-G59.3, G28, G30, G92, TLO, last probe). Pure read, allowed read-only. */
  async readOffsets(source: CommandSource): Promise<Offsets> {
    return parseOffsets(await this.command("$#", source));
  }

  private trackHoming(s: MachineStatus): void {
    if (s.state === "Home") this.homingSeen = true;
    // `play` only runs when homed (firmware raises alarm 15 otherwise), so a job in progress proves it.
    if (this.homed === undefined && s.progress !== undefined && (s.state === "Run" || s.state === "Pause" || s.state === "Tool" || s.state === "Hold")) this.homed = true;
    if (s.state === "Alarm" && (s.haltReason === 2 || s.haltReason === 15)) {
      this.homed = false;
      this.homeRequested = false;
    } else if (this.homeRequested && this.homingSeen && s.state !== "Home") {
      this.homeRequested = false;
      this.homed = s.state !== "Alarm";
    }
  }

  /** Relative step jog. Stock Z1 `$J` sends no `ok`, so don't wait for one. */
  async jogStep(axis: JogAxis, distance: number, feed: number, source: CommandSource): Promise<void> {
    if (!Number.isFinite(distance) || !Number.isFinite(feed) || feed <= 0) throw new Error("bad jog");
    await this.command(`$J ${axis.toUpperCase()}${round(distance)} F${round(feed)}`, source, { expectReply: false });
  }

  /** Continuous jog (`$J -c`); keep alive via poll loop; stop with jogStop(). UNVERIFIED on stock Z1. */
  async jogStart(axis: JogAxis, direction: 1 | -1, feed: number, source: CommandSource): Promise<void> {
    await this.command(`$J -c ${axis.toUpperCase()}${direction} F${round(feed)}`, source, { expectReply: false });
    this.jogging = true;
  }

  jogStop(source: CommandSource): void {
    if (!this.jogging) return;
    this.jogging = false;
    try {
      this.realtime("jogStop", source);
    } catch {
      /* not connected; nothing to stop */
    }
  }

  // ---------- internals ----------

  private pump(): void {
    if (this.active || !this.transport || this.uploadCtl || this.uploadStarting) return;
    const cmd = this.queue.shift();
    if (!cmd) return;
    const timeout = setTimeout(() => this.finishActive(), this.opts.commandTimeoutMs);
    this.active = { cmd, lines: [], quietTimer: undefined, timeout };
    this.emit("sent", cmd.line, cmd.source);
    if (/^(\$H|G28(\.2)?)$/i.test(cmd.line)) {
      this.homed = false; // firmware clears the homed flags when a homing cycle starts
      this.homeRequested = true;
      this.homingSeen = false;
    }
    this.transport.write(commandFrame(cmd.line));
    if (!cmd.expectReply) {
      // brief window to catch an immediate error line, then move on
      this.active.quietTimer = setTimeout(() => this.finishActive(), 60);
    }
  }

  private finishActive(): void {
    const a = this.active;
    if (!a) return;
    clearTimeout(a.timeout);
    clearTimeout(a.quietTimer);
    this.active = undefined;
    // A fast homing cycle can finish between polls; the `ok` to $H marks it seen.
    if (this.homeRequested && /^(\$H|G28(\.2)?)$/i.test(a.cmd.line) && a.lines.some((l) => /^ok/i.test(l))) this.homingSeen = true;
    a.cmd.resolve(a.lines);
    this.pump();
  }

  private onReplyLine(line: string, terminal: boolean): void {
    const a = this.active;
    if (!a) return;
    a.lines.push(line);
    clearTimeout(a.quietTimer);
    if (terminal || /^(ok|error)/i.test(line)) {
      this.finishActive();
      return;
    }
    a.quietTimer = setTimeout(() => this.finishActive(), this.opts.replyQuietMs);
  }

  private failAll(reason: string): void {
    const err = new Error(reason);
    if (this.active) {
      clearTimeout(this.active.timeout);
      clearTimeout(this.active.quietTimer);
      this.active.cmd.reject(err);
      this.active = undefined;
    }
    for (const c of this.queue.splice(0)) c.reject(err);
    const u = this.uploadCtl;
    if (u) {
      clearTimeout(u.timer);
      this.uploadCtl = undefined;
      u.reject(err);
    }
  }

  private setState(s: ConnectionState): void {
    if (s === this.state) return;
    this.state = s;
    this.emit("connection", s);
  }

  private startDiscovery(port: number): void {
    const udp = createSocket({ type: "udp4", reuseAddr: true });
    udp.on("message", (msg) => {
      const info = parseDiscovery(msg.toString("utf8"));
      if (!info) return;
      const isNew = !this.discoveredInfo || this.discoveredInfo.ip !== info.ip;
      const changed = JSON.stringify(this.discoveredInfo) !== JSON.stringify(info);
      this.discoveredInfo = info;
      if (changed) this.emit("discovered", info); // broadcasts arrive every ~0.5 s; only report changes
      if (isNew && !this.opts.host && !this.transport && !this.released) {
        clearTimeout(this.reconnectTimer);
        void this.connect();
      }
    });
    udp.on("error", (e) => this.emit("log", `discovery error: ${e.message}`));
    udp.bind(port);
    this.udp = udp;
  }

  private async connect(): Promise<void> {
    if (this.stopped || this.released || this.transport) return;
    const host = this.host;
    if (!host) {
      this.setState("disconnected");
      this.emit("log", "waiting for discovery broadcast");
      return;
    }
    if (this.discoveredInfo?.ip === host && this.discoveredInfo.busy) {
      this.setState("busy");
      this.scheduleReconnect();
      return;
    }
    this.setState("connecting");
    try {
      const t = await this.opts.transport(host, this.opts.port);
      if (this.stopped || this.released) {
        t.close();
        return;
      }
      this.transport = t;
      this.decoder = new FrameDecoder();
      this.lastFrameAt = Date.now();
      this.lastStatusAt = 0;
      this.homed = undefined;
      this.homeRequested = false;
      t.onData((chunk) => this.onData(chunk));
      t.onClose((reason) => {
        if (this.transport !== t) return;
        this.transport = undefined;
        this.stopPolling();
        this.failAll(`connection closed: ${reason}`);
        this.emit("log", `connection closed: ${reason}`);
        if (this.state !== "busy" && this.state !== "released") this.setState("disconnected");
        this.scheduleReconnect();
      });
      this.setState("connected");
      this.backoffMs = 1000;
      this.startPolling();
      void this.readIdentity(host);
    } catch (e) {
      this.emit("log", `connect failed: ${(e as Error).message}`);
      this.setState("disconnected");
      this.scheduleReconnect();
    }
  }

  private async readIdentity(host: string): Promise<void> {
    const id: MachineIdentity = { host, name: this.discoveredInfo?.name, model: undefined, serial: undefined, firmware: undefined };
    for (const c of ["version", "model", "sn-get"]) {
      try {
        for (const line of await this.command(c, "server")) {
          const kv = parseKeyValue(line);
          if (!kv) continue;
          if (kv.key === "version") id.firmware = kv.value;
          if (kv.key === "model") id.model = kv.value.split(",")[0]?.trim();
          if (kv.key === "sn") id.serial = kv.value;
        }
      } catch {
        /* keep partial identity */
      }
    }
    this.identity = id;
    this.emit("connection", this.state);
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.released) return;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => void this.connect(), this.backoffMs);
    this.backoffMs = Math.min(this.backoffMs * 2, 30000);
  }

  private teardown(reason: string): void {
    this.stopPolling();
    this.jogging = false;
    const t = this.transport;
    this.transport = undefined;
    this.failAll(reason);
    t?.close();
  }

  private startPolling(): void {
    this.stopPolling();
    this.pollTimer = setInterval(() => this.tick(), this.opts.pollMs);
  }
  private stopPolling(): void {
    clearInterval(this.pollTimer);
    this.pollTimer = undefined;
  }

  private tick(): void {
    if (!this.transport) return;
    const now = Date.now();
    if (now - this.lastFrameAt > this.opts.deadMs) {
      this.emit("log", "machine silent too long; reconnecting");
      this.teardown("machine silent");
      this.setState("disconnected");
      this.scheduleReconnect();
      return;
    }
    const statusAge = now - (this.lastStatusAt || this.lastFrameAt);
    if (statusAge > this.opts.staleMs && this.state === "connected") this.setState("stale");
    this.transport.write(realtimeFrame(REALTIME.status));
    if (this.jogging) this.transport.write(realtimeFrame(REALTIME.jogKeepalive));
  }

  private onData(chunk: Uint8Array): void {
    this.lastFrameAt = Date.now();
    for (const f of this.decoder.push(chunk)) {
      this.emit("frame", f);
      const up = this.uploadCtl;
      if (up && (f.type >= FrameType.FileStart && f.type <= FrameType.FileRetry || f.type === FrameType.Busy || f.type === FrameType.LoadError)) {
        this.applyUpload(up, up.session.onFrame(f));
        continue;
      }
      const text = td.decode(f.payload);
      switch (f.type) {
        case FrameType.Status: {
          const s = parseStatus(text);
          if (s) {
            this.lastStatus = s;
            this.lastStatusAt = Date.now();
            this.trackHoming(s);
            if (this.state === "stale") this.setState("connected");
            this.emit("status", s);
          }
          break;
        }
        case FrameType.Diagnose: {
          const d = parseDiagnose(text);
          if (d) {
            this.lastDiagnose = d;
            this.emit("diagnose", d);
          }
          this.emitLines(text, false);
          break;
        }
        case FrameType.Text:
        case FrameType.LoadInfo:
          this.emitLines(text, false);
          break;
        case FrameType.LoadFinish:
        case FrameType.LoadError:
          this.emitLines(text, true);
          break;
        case FrameType.Busy:
          this.emit("log", "machine reports busy (another client holds it)");
          this.teardown("machine busy");
          this.setState("busy");
          this.scheduleReconnect();
          break;
        default:
          this.emit("log", `unhandled frame 0x${f.type.toString(16)}`);
      }
    }
  }

  private emitLines(text: string, terminal: boolean): void {
    const lines = text.split(/\r?\n/).filter((l) => l.length > 0);
    lines.forEach((l, i) => {
      this.emit("text", l);
      this.onReplyLine(l, terminal && i === lines.length - 1);
    });
    if (lines.length === 0 && terminal) this.finishActive();
  }
}

function round(n: number): string {
  return String(Math.round(n * 10000) / 10000);
}
