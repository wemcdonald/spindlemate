/**
 * Simulator of the Z1 camera websocket (port 82, path /ws_video). After the text message
 * `start_stream` it sends one binary JPEG per frame (~10 fps) until `stop_stream` or disconnect.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer, type WebSocket } from "ws";

/** 64x48 gradient JPEG. */
export const TEST_JPEG = Buffer.from(
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDABQODxIPDRQSEBIXFRQYHjIhHhwcHj0sLiQySUBMS0dARkVQWnNiUFVtVkVGZIhlbXd7gYKBTmCNl4x9lnN+gXz/2wBDARUXFx4aHjshITt8U0ZTfHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHz/wAARCAAwAEADASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDl1jqRY6mWOpFjr0nMzhMhWOpFjqVY6kWOs3M7ITIljqRY6lWOpFjrJzOyEyFY6kWOpljqRY6zczshMzVjqRY6mWOnrHVuZ8dCZEsdSLHUqx1IsdZOZ2QmRLHT1jqZY6kWOs3M7ITIVjqRY6mWOnrHWbmdsJmcsdSLHUqx1IsdW5nxsJkSx09Y6mWOpFjrJzOyEyFY6kWOpljqRY6zczthMhWOpFjqVY6kWOs3M7ITP//Z",
  "base64",
);

export interface FakeCameraOptions {
  /** default 82; 0 = ephemeral */
  port?: number;
  host?: string;
  fps?: number;
}

export class FakeCamera {
  private http: Server | undefined;
  private wss: WebSocketServer | undefined;
  private readonly timers = new Map<WebSocket, ReturnType<typeof setInterval>>();
  /** total connections accepted */
  connections = 0;
  /** connections currently open */
  open = 0;
  /** how many `start_stream` / `stop_stream` messages were received */
  starts = 0;
  stops = 0;
  framesSent = 0;

  constructor(private readonly o: FakeCameraOptions = {}) {}

  async start(): Promise<{ port: number }> {
    const http = createServer();
    const wss = new WebSocketServer({ server: http, path: "/ws_video" });
    this.http = http;
    this.wss = wss;
    wss.on("connection", (ws) => {
      this.connections++;
      this.open++;
      ws.on("message", (data, isBinary) => {
        if (isBinary) return;
        const cmd = String(data);
        if (cmd === "start_stream") {
          this.starts++;
          this.stopStream(ws);
          this.timers.set(
            ws,
            setInterval(() => {
              if (ws.readyState !== 1) return;
              this.framesSent++;
              ws.send(TEST_JPEG);
            }, 1000 / (this.o.fps ?? 10)),
          );
        } else if (cmd === "stop_stream") {
          this.stops++;
          this.stopStream(ws);
        }
      });
      ws.on("close", () => {
        this.open--;
        this.stopStream(ws);
      });
      ws.on("error", () => undefined);
    });
    await new Promise<void>((resolve) => http.listen(this.o.port ?? 82, this.o.host ?? "127.0.0.1", resolve));
    return { port: (http.address() as AddressInfo).port };
  }

  private stopStream(ws: WebSocket): void {
    const t = this.timers.get(ws);
    if (t) clearInterval(t);
    this.timers.delete(ws);
  }

  async stop(): Promise<void> {
    for (const ws of this.wss?.clients ?? []) {
      this.stopStream(ws);
      ws.terminate();
    }
    await new Promise<void>((resolve) => (this.wss ? this.wss.close(() => resolve()) : resolve()));
    await new Promise<void>((resolve) => (this.http ? this.http.close(() => resolve()) : resolve()));
  }
}
