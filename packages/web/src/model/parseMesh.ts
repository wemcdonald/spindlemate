/**
 * Model file → indexed triangle mesh (model units), for the bed and the Part tab.
 *
 *  - STL (binary + ASCII), OBJ: three's examples loaders, DOM-free, so they run in the worker.
 *  - STEP/STP: occt-import-js (OpenCascade compiled to WASM, LGPL-2.1, ~7.6 MB wasm, ~2.6 MB
 *    gzipped), loaded only when a STEP file is shown; the wasm is fetched from the web build.
 *  - GLB/GLTF, 3MF: three's loaders need the DOM (images, DOMParser), so they parse on the main
 *    thread (see load.ts).
 */
import type { Mesh, Object3D } from "three";
import { capTriangles, weld, type MeshData } from "../bed/model.ts";

export type ModelFormat = "stl" | "obj" | "glb" | "gltf" | "3mf" | "step";

export function formatOf(path: string): ModelFormat | undefined {
  const ext = /\.([A-Za-z0-9]+)$/.exec(path)?.[1]?.toLowerCase();
  if (ext === "stp" || ext === "step") return "step";
  if (ext === "stl" || ext === "obj" || ext === "glb" || ext === "gltf" || ext === "3mf") return ext;
  return undefined;
}

/** Formats that parse in the worker (no DOM). */
export const WORKER_FORMATS: ReadonlySet<ModelFormat> = new Set(["stl", "obj", "step"]);

/** Flatten a three.js object tree (world transforms applied) into one indexed mesh. */
export async function flattenObject(root: Object3D): Promise<{ positions: Float32Array; index: Uint32Array }> {
  root.updateMatrixWorld(true);
  const { Vector3 } = await import("three");
  const pos: number[] = [];
  const idx: number[] = [];
  const v = new Vector3();
  root.traverse((o) => {
    const mesh = o as Mesh;
    if (!(mesh as { isMesh?: boolean }).isMesh || !mesh.geometry) return;
    const g = mesh.geometry;
    const p = g.getAttribute("position");
    if (!p) return;
    const base = pos.length / 3;
    for (let i = 0; i < p.count; i++) {
      v.fromBufferAttribute(p, i).applyMatrix4(mesh.matrixWorld);
      pos.push(v.x, v.y, v.z);
    }
    const ix = g.getIndex();
    if (ix) for (let i = 0; i < ix.count; i++) idx.push(base + ix.getX(i));
    else for (let i = 0; i < p.count; i++) idx.push(base + i);
  });
  return { positions: Float32Array.from(pos), index: Uint32Array.from(idx) };
}

async function parseStl(buf: ArrayBuffer): Promise<{ positions: Float32Array; index: Uint32Array | undefined }> {
  const { STLLoader } = await import("three/examples/jsm/loaders/STLLoader.js");
  const g = new STLLoader().parse(buf);
  const p = g.getAttribute("position");
  return { positions: Float32Array.from(p.array as ArrayLike<number>), index: undefined };
}

async function parseObj(buf: ArrayBuffer): Promise<{ positions: Float32Array; index: Uint32Array }> {
  const { OBJLoader } = await import("three/examples/jsm/loaders/OBJLoader.js");
  return flattenObject(new OBJLoader().parse(new TextDecoder().decode(buf)));
}

interface OcctMesh {
  attributes: { position: { array: ArrayLike<number> } };
  index?: { array: ArrayLike<number> };
}
export interface OcctResult {
  success: boolean;
  meshes: OcctMesh[];
}
interface Occt {
  ReadFile(format: string, buffer: Uint8Array, params: unknown): OcctResult;
}

let occt: Promise<Occt> | undefined;

function loadOcct(): Promise<Occt> {
  occt ??= (async () => {
    const [{ default: init }, { default: wasmUrl }] = await Promise.all([import("occt-import-js"), import("occt-import-js/dist/occt-import-js.wasm?url")]);
    const res = await fetch(wasmUrl);
    if (!res.ok) throw new Error(`STEP reader failed to load (HTTP ${res.status})`);
    const wasmBinary = await res.arrayBuffer();
    return (await init({ wasmBinary, locateFile: (p: string) => p })) as Occt;
  })();
  occt.catch(() => (occt = undefined));
  return occt;
}

/** Tessellation: millimetres, chord error 0.2 % of the part's size, 0.5 rad angular. */
export const STEP_PARAMS = { linearUnit: "millimeter", linearDeflectionType: "bounding_box_ratio", linearDeflection: 0.002, angularDeflection: 0.5 } as const;

async function parseStep(buf: ArrayBuffer): Promise<{ positions: Float32Array; index: Uint32Array }> {
  const o = await loadOcct();
  return occtToRaw(o.ReadFile("step", new Uint8Array(buf), STEP_PARAMS));
}

/** occt-import-js result → one indexed mesh (all bodies). */
export function occtToRaw(r: OcctResult): { positions: Float32Array; index: Uint32Array } {
  if (!r.success) throw new Error("STEP file could not be read");
  const pos: number[] = [];
  const idx: number[] = [];
  for (const m of r.meshes) {
    const base = pos.length / 3;
    const p = m.attributes.position.array;
    for (let i = 0; i < p.length; i++) pos.push(p[i]!);
    if (m.index) for (let i = 0; i < m.index.array.length; i++) idx.push(base + m.index.array[i]!);
    else for (let i = 0; i < p.length / 3; i++) idx.push(base + i);
  }
  return { positions: Float32Array.from(pos), index: Uint32Array.from(idx) };
}

/** Parse a worker-safe format and cap it. */
export async function parseWorkerFormat(fmt: ModelFormat, buf: ArrayBuffer, maxTriangles: number): Promise<MeshData> {
  let raw: { positions: Float32Array; index: Uint32Array | undefined };
  if (fmt === "stl") raw = await parseStl(buf);
  else if (fmt === "obj") raw = await parseObj(buf);
  else if (fmt === "step") raw = await parseStep(buf);
  else throw new Error(`${fmt} must be parsed on the main thread`);
  return finish(raw, maxTriangles);
}

export function finish(raw: { positions: Float32Array; index: Uint32Array | undefined }, maxTriangles: number): MeshData {
  if (raw.positions.length === 0) throw new Error("The model has no triangles");
  return capTriangles(weld(raw.positions, raw.index), maxTriangles);
}
