import { spawn } from "node:child_process";
import { Duplex } from "node:stream";
import WebSocket from "ws";
import type { TransportKind } from "./transport.js";

/** Z1 camera websocket port. */
export const Z1_CAMERA_PORT = 82;
export const Z1_CAMERA_PATH = "/ws_video";

export type CameraState = "idle" | "connecting" | "live" | "error";
export interface CameraStatus {
  state: CameraState;
  message: string | undefined;
}

/** An upstream camera. One start() at a time. */
export interface CameraSource {
  /** Begin streaming. `onFrame` gets one JPEG per call; `onClose` fires once if the upstream ends on its own. */
  start(onFrame: (jpeg: Buffer) => void, onClose: (reason: string) => void): void;
  stop(): void;
}

/** Creates the raw byte connection under the ws client (replaces net.connect). */
export type SocketFactory = (host: string, port: number) => Duplex;

/**
 * Duplex over a child process's stdio. Carries the few net.Socket methods that node's http client
 * and ws call on the connection, as no-ops.
 */
class StdioSocket extends Duplex {
  readonly connecting = false;
  constructor(private readonly child: ReturnType<typeof spawn>) {
    super();
    child.stdout?.on("data", (d: Buffer) => {
      if (!this.push(d)) child.stdout?.pause();
    });
    child.stdout?.on("end", () => this.push(null));
    child.on("error", (e) => this.destroy(e));
    child.on("exit", () => this.push(null));
    child.stdin?.on("error", () => undefined);
  }
  override _read(): void {
    this.child.stdout?.resume();
  }
  override _write(chunk: Buffer, _enc: BufferEncoding, cb: (e?: Error | null) => void): void {
    if (this.child.stdin?.writable) this.child.stdin.write(chunk, (e) => cb(e));
    else cb();
  }
  override _destroy(err: Error | null, cb: (e?: Error | null) => void): void {
    this.child.kill();
    cb(err);
  }
  setNoDelay(): this {
    return this;
  }
  setKeepAlive(): this {
    return this;
  }
  setTimeout(): this {
    return this;
  }
  ref(): this {
    return this;
  }
  unref(): this {
    return this;
  }
}

/** Relays through the Apple-signed /usr/bin/nc (macOS Local Network privacy blocks node). Dev-only. */
export const ncSocketFactory: SocketFactory = (host, port) =>
  new StdioSocket(spawn("/usr/bin/nc", [host, String(port)], { stdio: ["pipe", "pipe", "ignore"] }));

export function socketFactoryFor(kind: TransportKind): SocketFactory | undefined {
  return kind === "nc" ? ncSocketFactory : undefined;
}

export interface Z1CameraOptions {
  /** Current machine host (driver.host); undefined when not discovered yet. */
  host: () => string | undefined;
  port?: number;
  /** undefined = plain TCP via ws. */
  socketFactory?: SocketFactory | undefined;
}

export class Z1CameraSource implements CameraSource {
  private ws: WebSocket | undefined;

  constructor(private readonly o: Z1CameraOptions) {}

  start(onFrame: (jpeg: Buffer) => void, onClose: (reason: string) => void): void {
    this.stop();
    const host = this.o.host();
    if (!host) {
      queueMicrotask(() => onClose("machine host unknown (not discovered yet)"));
      return;
    }
    const port = this.o.port ?? Z1_CAMERA_PORT;
    const factory = this.o.socketFactory;
    const ws = new WebSocket(`ws://${host}:${port}${Z1_CAMERA_PATH}`, {
      handshakeTimeout: 5000,
      ...(factory ? { createConnection: () => factory(host, port) } : {}),
    });
    this.ws = ws;
    let closed = false;
    const fire = (r: string) => {
      if (closed) return;
      closed = true;
      if (this.ws === ws) this.ws = undefined;
      onClose(r);
    };
    ws.on("open", () => ws.send("start_stream"));
    ws.on("message", (data, isBinary) => {
      if (!isBinary) return;
      onFrame(Buffer.isBuffer(data) ? data : Buffer.concat(data as Buffer[]));
    });
    ws.on("error", (e) => fire(e.message));
    ws.on("close", () => fire("camera connection closed"));
  }

  stop(): void {
    const ws = this.ws;
    this.ws = undefined;
    if (!ws) return;
    ws.removeAllListeners("message");
    ws.on("error", () => undefined);
    try {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send("stop_stream", () => ws.close());
        setTimeout(() => ws.terminate(), 1000).unref();
      } else ws.terminate();
    } catch {
      ws.terminate();
    }
  }
}

/** What the broker needs from a viewer socket. */
export interface CameraClient {
  readyState: number;
  bufferedAmount: number;
  send(data: Buffer | string): void;
}

export interface BrokerOptions {
  /** Keep the upstream this long after the last viewer leaves. */
  idleMs: number;
  /** Skip frames for a client whose send buffer exceeds this. */
  maxBuffered: number;
  /** Wait before reconnecting the upstream when it drops while viewers remain. */
  retryMs: number;
}

export const DEFAULT_BROKER_OPTIONS: BrokerOptions = { idleMs: 5000, maxBuffered: 1024 * 1024, retryMs: 2000 };

/**
 * One upstream camera connection shared by all viewers. Connects when the first viewer subscribes
 * and disconnects `idleMs` after the last leaves.
 */
export class CameraBroker {
  private readonly clients = new Set<CameraClient>();
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private running = false;
  private current: CameraStatus = { state: "idle", message: undefined };
  /** frames dropped for slow clients (diagnostics/tests) */
  dropped = 0;

  constructor(
    private readonly source: CameraSource,
    private readonly opts: BrokerOptions = DEFAULT_BROKER_OPTIONS,
  ) {}

  get viewers(): number {
    return this.clients.size;
  }
  get status(): CameraStatus {
    return this.current;
  }
  /** Upstream is connected or connecting (including the idle grace period). */
  get upstreamActive(): boolean {
    return this.running;
  }

  subscribe(client: CameraClient): () => void {
    this.clients.add(client);
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
    client.send(JSON.stringify(this.current));
    if (!this.running) this.startUpstream();
    return () => this.unsubscribe(client);
  }

  private unsubscribe(client: CameraClient): void {
    if (!this.clients.delete(client) || this.clients.size > 0) return;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (this.clients.size === 0) this.stopUpstream();
    }, this.opts.idleMs);
  }

  private startUpstream(): void {
    this.running = true;
    this.setStatus({ state: "connecting", message: undefined });
    this.source.start(
      (jpeg) => this.onFrame(jpeg),
      (reason) => {
        if (!this.running) return;
        this.running = false;
        this.setStatus({ state: "error", message: reason });
        if (this.clients.size > 0) {
          this.retryTimer = setTimeout(() => {
            this.retryTimer = undefined;
            if (this.clients.size > 0 && !this.running) this.startUpstream();
          }, this.opts.retryMs);
        }
      },
    );
  }

  private stopUpstream(): void {
    if (!this.running) return;
    this.running = false;
    this.source.stop();
    this.setStatus({ state: "idle", message: undefined });
  }

  private onFrame(jpeg: Buffer): void {
    if (this.current.state !== "live") this.setStatus({ state: "live", message: undefined });
    for (const c of this.clients) {
      if (c.readyState !== 1) continue;
      if (c.bufferedAmount > this.opts.maxBuffered) {
        this.dropped++;
        continue;
      }
      c.send(jpeg);
    }
  }

  private setStatus(s: CameraStatus): void {
    if (s.state === this.current.state && s.message === this.current.message) return;
    this.current = s;
    const text = JSON.stringify(s);
    for (const c of this.clients) if (c.readyState === 1) c.send(text);
  }

  /** Stop everything (server shutdown). */
  close(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.clients.clear();
    this.stopUpstream();
  }
}
