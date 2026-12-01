import { parseWorkerFormat, type ModelFormat } from "./parseMesh.ts";

interface Req {
  format: ModelFormat;
  buffer: ArrayBuffer;
  maxTriangles: number;
}

interface WorkerScope {
  postMessage(msg: unknown, transfer?: Transferable[]): void;
  onmessage: ((e: MessageEvent<Req>) => void) | null;
}
const ctx = self as unknown as WorkerScope;
ctx.onmessage = (e) => {
  parseWorkerFormat(e.data.format, e.data.buffer, e.data.maxTriangles).then(
    (m) => ctx.postMessage({ ok: true, mesh: m }, [m.positions.buffer, m.index.buffer]),
    (err: unknown) => ctx.postMessage({ ok: false, message: err instanceof Error ? err.message : String(err) }),
  );
};
