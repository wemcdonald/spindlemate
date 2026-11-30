import { build } from "./build.ts";

interface WorkerScope {
  postMessage(msg: unknown, transfer: Transferable[]): void;
  onmessage: ((e: MessageEvent<string>) => void) | null;
}
const ctx = self as unknown as WorkerScope;
ctx.onmessage = (e) => {
  const d = build(e.data);
  ctx.postMessage(d, [d.positions.buffer, d.kinds.buffer, d.lines.buffer]);
};
