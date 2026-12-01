import type { PreviewData } from "./build.ts";

/** Interpret a G-code file into a polyline in a worker; falls back to the main thread if workers fail. */
export function parse(text: string): Promise<PreviewData> {
  return new Promise((resolve, reject) => {
    let worker: Worker | undefined;
    const fallback = () => {
      worker?.terminate();
      import("./build.ts").then((m) => resolve(m.build(text)), reject);
    };
    try {
      worker = new Worker(new URL("./previewWorker.ts", import.meta.url), { type: "module" });
      worker.onmessage = (e: MessageEvent<PreviewData>) => {
        resolve(e.data);
        worker?.terminate();
      };
      worker.onerror = fallback;
      worker.postMessage(text);
    } catch {
      fallback();
    }
  });
}
