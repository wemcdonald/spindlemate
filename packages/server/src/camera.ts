import { Z1CameraSource, Z1_CAMERA_PATH, Z1_CAMERA_PORT, ncSocketFactory, socketFactoryFor, type CameraSource, type CameraState, type CameraStatus, type SocketFactory, type Z1CameraOptions } from "makera-z1/node";

export { Z1CameraSource, Z1_CAMERA_PATH, Z1_CAMERA_PORT, ncSocketFactory, socketFactoryFor, type CameraSource, type CameraState, type CameraStatus, type SocketFactory, type Z1CameraOptions };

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
