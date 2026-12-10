import { spawn } from "node:child_process";
import { Socket } from "node:net";

/** Byte pipe to the machine. One instance per connection attempt. */
export interface Transport {
  write(bytes: Uint8Array): void;
  close(): void;
  onData(cb: (chunk: Uint8Array) => void): void;
  /** Called once when the pipe closes for any reason. */
  onClose(cb: (reason: string) => void): void;
}

export type TransportKind = "tcp" | "nc";

export interface TransportFactory {
  (host: string, port: number): Promise<Transport>;
}

export const tcpTransport: TransportFactory = (host, port) =>
  new Promise((resolve, reject) => {
    const sock = new Socket();
    sock.setNoDelay(true);
    sock.setKeepAlive(true, 5000);
    const onErr = (e: Error) => reject(e);
    sock.once("error", onErr);
    sock.setTimeout(5000, () => sock.destroy(new Error("connect timeout")));
    sock.connect(port, host, () => {
      sock.off("error", onErr);
      sock.setTimeout(0);
      let closeCb: ((r: string) => void) | undefined;
      let closed = false;
      const fire = (r: string) => {
        if (closed) return;
        closed = true;
        closeCb?.(r);
      };
      sock.on("error", (e) => fire(e.message));
      sock.on("close", () => fire("socket closed"));
      resolve({
        write: (b) => sock.write(b),
        close: () => sock.destroy(),
        onData: (cb) => sock.on("data", (d: Buffer) => cb(new Uint8Array(d))),
        onClose: (cb) => {
          closeCb = cb;
        },
      });
    });
  });

/**
 * Relays through the Apple-signed `/usr/bin/nc`. Works around macOS Local Network
 * privacy blocking unsigned binaries (node) from reaching LAN hosts. Dev-only.
 */
export const ncTransport: TransportFactory = (host, port) =>
  new Promise((resolve, reject) => {
    const child = spawn("/usr/bin/nc", [host, String(port)], { stdio: ["pipe", "pipe", "pipe"] });
    let settled = false;
    let stderr = "";
    let closeCb: ((r: string) => void) | undefined;
    let closed = false;
    const fire = (r: string) => {
      if (closed) return;
      closed = true;
      closeCb?.(r);
    };
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
    child.on("error", (e) => {
      if (!settled) reject(e);
      fire(e.message);
    });
    child.on("exit", (code) => {
      const r = `nc exited ${code ?? "?"} ${stderr.trim()}`;
      if (!settled) {
        settled = true;
        reject(new Error(r));
      }
      fire(r);
    });
    // nc gives no connect signal; treat as connected if still alive shortly after spawn.
    setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({
        write: (b) => {
          if (!closed) child.stdin.write(b);
        },
        close: () => child.kill(),
        onData: (cb) => child.stdout.on("data", (d: Buffer) => cb(new Uint8Array(d))),
        onClose: (cb) => {
          closeCb = cb;
        },
      });
    }, 300);
  });

export function transportFor(kind: TransportKind): TransportFactory {
  return kind === "nc" ? ncTransport : tcpTransport;
}
