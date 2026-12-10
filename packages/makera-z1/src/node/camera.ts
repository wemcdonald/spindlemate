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
