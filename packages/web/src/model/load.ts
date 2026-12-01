/**
 * Fetch + parse part models, off the main thread where the format allows (STL, OBJ, STEP), with a
 * small cache keyed by part, commit and path. The server sends an md5 ETag, so a re-fetch after a
 * new commit only downloads files that changed.
 */
import { useEffect, useState } from "react";
import type { MeshData } from "../bed/model.ts";
import { finish, flattenObject, formatOf, WORKER_FORMATS, type ModelFormat } from "./parseMesh.ts";

/** Triangle cap for the bed view (whole scene stays interactive on a laptop GPU). */
export const BED_MAX_TRIANGLES = 150_000;
/** Triangle cap for the Part tab viewer. */
export const VIEWER_MAX_TRIANGLES = 400_000;

export function partFileUrl(partId: string, path: string): string {
  return `/api/parts/${encodeURIComponent(partId)}/files/${path.split("/").map(encodeURIComponent).join("/")}`;
}

function inWorker(format: ModelFormat, buffer: ArrayBuffer, maxTriangles: number): Promise<MeshData> {
  return new Promise((resolve, reject) => {
    let worker: Worker | undefined;
    const fallback = () => {
      worker?.terminate();
      import("./parseMesh.ts").then((m) => m.parseWorkerFormat(format, buffer, maxTriangles)).then(resolve, reject);
    };
    try {
      worker = new Worker(new URL("./modelWorker.ts", import.meta.url), { type: "module" });
      worker.onmessage = (e: MessageEvent<{ ok: true; mesh: MeshData } | { ok: false; message: string }>) => {
        worker?.terminate();
        if (e.data.ok) resolve(e.data.mesh);
        else reject(new Error(e.data.message));
      };
      worker.onerror = (e) => {
        e.preventDefault();
        fallback();
      };
      const copy = buffer.slice(0); // keep the original for the main-thread fallback
      worker.postMessage({ format, buffer: copy, maxTriangles }, [copy]);
    } catch {
      fallback();
    }
  });
}

async function onMain(format: ModelFormat, buffer: ArrayBuffer, maxTriangles: number): Promise<MeshData> {
  if (format === "3mf") {
    const { ThreeMFLoader } = await import("three/examples/jsm/loaders/3MFLoader.js");
    return finish(await flattenObject(new ThreeMFLoader().parse(buffer)), maxTriangles);
  }
  const { GLTFLoader } = await import("three/examples/jsm/loaders/GLTFLoader.js");
  const gltf = await new GLTFLoader().parseAsync(buffer, "");
  return finish(await flattenObject(gltf.scene), maxTriangles);
}

const cache = new Map<string, Promise<MeshData>>();

export function loadModel(partId: string, path: string, version: string | undefined, maxTriangles: number): Promise<MeshData> {
  const key = `${partId}\0${version ?? ""}\0${path}\0${maxTriangles}`;
  let p = cache.get(key);
  if (!p) {
    p = (async () => {
      const format = formatOf(path);
      if (!format) throw new Error(`${path}: not a model format this viewer reads`);
      const res = await fetch(partFileUrl(partId, path), { credentials: "same-origin" });
      if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
      const buf = await res.arrayBuffer();
      return WORKER_FORMATS.has(format) ? inWorker(format, buf, maxTriangles) : onMain(format, buf, maxTriangles);
    })();
    p.catch(() => cache.delete(key));
    cache.set(key, p);
    while (cache.size > 6) {
      const first = cache.keys().next().value;
      if (first === undefined) break;
      cache.delete(first);
    }
  }
  return p;
}

export interface ModelLoad {
  state: "loading" | "ready" | "error";
  mesh: MeshData | undefined;
  message: string | undefined;
}

export function useModelMesh(partId: string | undefined, path: string | undefined, version: string | undefined, maxTriangles: number): ModelLoad | undefined {
  const [load, setLoad] = useState<ModelLoad | undefined>(undefined);
  useEffect(() => {
    if (partId === undefined || path === undefined) {
      setLoad(undefined);
      return;
    }
    let dead = false;
    setLoad({ state: "loading", mesh: undefined, message: undefined });
    loadModel(partId, path, version, maxTriangles).then(
      (mesh) => !dead && setLoad({ state: "ready", mesh, message: undefined }),
      (e: unknown) => !dead && setLoad({ state: "error", mesh: undefined, message: e instanceof Error ? e.message : String(e) }),
    );
    return () => {
      dead = true;
    };
  }, [partId, path, version, maxTriangles]);
  return load;
}
