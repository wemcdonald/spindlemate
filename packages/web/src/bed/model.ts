/**
 * Part 3D model on the bed: placement transforms, triangle-count capping and flat-view silhouettes.
 * Pure (no three.js, no DOM): matrices are column-major number[16] like THREE.Matrix4.elements.
 *
 * Placement (`ModelPlacement`, protocol/project.ts): model units → mm, rotate X then Y then Z about
 * the model origin, translate; `origin: wcs` adds the setup's work zero (machine coords). In a rotary
 * setup the result then turns by work A about the rotary axis.
 */
import type { ModelPlacement, Vec3 } from "@spindlemate/protocol";

export type Mat4 = number[];

export const IDENTITY: Mat4 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

export function mul(a: Mat4, b: Mat4): Mat4 {
  const o = new Array<number>(16).fill(0);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
    let s = 0;
    for (let k = 0; k < 4; k++) s += a[k * 4 + r]! * b[c * 4 + k]!;
    o[c * 4 + r] = s;
  }
  return o;
}

export function translation(t: Vec3): Mat4 {
  return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, t.x, t.y, t.z, 1];
}

export function scaling(s: number): Mat4 {
  return [s, 0, 0, 0, 0, s, 0, 0, 0, 0, s, 0, 0, 0, 0, 1];
}

const rad = (d: number) => (d * Math.PI) / 180;

export function rotX(deg: number): Mat4 {
  const c = Math.cos(rad(deg)), s = Math.sin(rad(deg));
  return [1, 0, 0, 0, 0, c, s, 0, 0, -s, c, 0, 0, 0, 0, 1];
}
export function rotY(deg: number): Mat4 {
  const c = Math.cos(rad(deg)), s = Math.sin(rad(deg));
  return [c, 0, -s, 0, 0, 1, 0, 0, s, 0, c, 0, 0, 0, 0, 1];
}
export function rotZ(deg: number): Mat4 {
  const c = Math.cos(rad(deg)), s = Math.sin(rad(deg));
  return [c, s, 0, 0, -s, c, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
}

export function apply(m: Mat4, x: number, y: number, z: number): [number, number, number] {
  return [m[0]! * x + m[4]! * y + m[8]! * z + m[12]!, m[1]! * x + m[5]! * y + m[9]! * z + m[13]!, m[2]! * x + m[6]! * y + m[10]! * z + m[14]!];
}

/** Rotation by `deg` about the line through (·, y, z) parallel to X (the rotary axis). */
export function aboutAxis(y: number, z: number, deg: number): Mat4 {
  return mul(translation({ x: 0, y, z }), mul(rotX(deg), translation({ x: 0, y: -y, z: -z })));
}

/**
 * model → machine at work A = 0. `wcsZero`: machine position of the setup's work zero (needed for
 * origin "wcs"; undefined → the model can't be placed, returns undefined).
 */
export function placementMatrix(p: ModelPlacement, wcsZero: Vec3 | undefined): Mat4 | undefined {
  const t = p.transform;
  let base: Vec3;
  if (t.origin === "machine") base = { x: 0, y: 0, z: 0 };
  else if (wcsZero) base = wcsZero;
  else return undefined;
  const unit = p.units === "inch" ? 25.4 : 1;
  const r = mul(rotZ(t.rotateDeg.z), mul(rotY(t.rotateDeg.y), rotX(t.rotateDeg.x)));
  return mul(translation({ x: base.x + t.translate.x, y: base.y + t.translate.y, z: base.z + t.translate.z }), mul(r, scaling(unit)));
}

// ---------------------------------------------------------------------------
// meshes
// ---------------------------------------------------------------------------

/** Indexed triangle mesh in model units. */
export interface MeshData {
  positions: Float32Array;
  index: Uint32Array;
  /** triangles in the source file, before any capping */
  sourceTriangles: number;
}

export function meshBounds(m: Pick<MeshData, "positions">): { min: Vec3; max: Vec3 } | undefined {
  const p = m.positions;
  if (p.length < 3) return undefined;
  let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
  for (let i = 0; i < p.length; i += 3) {
    const x = p[i]!, y = p[i + 1]!, z = p[i + 2]!;
    if (x < x0) x0 = x;
    if (x > x1) x1 = x;
    if (y < y0) y0 = y;
    if (y > y1) y1 = y;
    if (z < z0) z0 = z;
    if (z > z1) z1 = z;
  }
  return { min: { x: x0, y: y0, z: z0 }, max: { x: x1, y: y1, z: z1 } };
}

/** Merge identical vertices (non-indexed STL soup → indexed). */
export function weld(positions: Float32Array, index: Uint32Array | undefined, tolerance = 1e-5): MeshData {
  const src = index ?? Uint32Array.from({ length: positions.length / 3 }, (_, i) => i);
  const map = new Map<string, number>();
  const out: number[] = [];
  const remap = new Uint32Array(positions.length / 3);
  const q = 1 / tolerance;
  for (let v = 0; v < positions.length / 3; v++) {
    const x = positions[v * 3]!, y = positions[v * 3 + 1]!, z = positions[v * 3 + 2]!;
    const key = `${Math.round(x * q)},${Math.round(y * q)},${Math.round(z * q)}`;
    let id = map.get(key);
    if (id === undefined) {
      id = out.length / 3;
      map.set(key, id);
      out.push(x, y, z);
    }
    remap[v] = id;
  }
  const idx = new Uint32Array(src.length);
  for (let i = 0; i < src.length; i++) idx[i] = remap[src[i]!]!;
  return { positions: Float32Array.from(out), index: idx, sourceTriangles: src.length / 3 };
}

/**
 * Cap the triangle count by vertex clustering: snap vertices to a grid sized so roughly
 * `maxTriangles` survive, drop degenerate triangles. Fast, rough, good enough for a bed preview.
 */
export function capTriangles(m: MeshData, maxTriangles: number): MeshData {
  let tris = m.index.length / 3;
  if (tris <= maxTriangles) return m;
  const b = meshBounds(m);
  if (!b) return m;
  const diag = Math.hypot(b.max.x - b.min.x, b.max.y - b.min.y, b.max.z - b.min.z) || 1;
  // cell ~ diag / sqrt(max/2): a surface of N cells² keeps ~2 triangles per cell
  let cell = diag / Math.sqrt(maxTriangles / 2);
  let out: MeshData = m;
  for (let tries = 0; tries < 6; tries++) {
    out = cluster(m, b.min, cell);
    tris = out.index.length / 3;
    if (tris <= maxTriangles) break;
    cell *= 1.5;
  }
  return { ...out, sourceTriangles: m.sourceTriangles };
}

function cluster(m: MeshData, o: Vec3, cell: number): MeshData {
  const p = m.positions;
  const cells = new Map<string, number>();
  const sums: number[] = [];
  const counts: number[] = [];
  const remap = new Uint32Array(p.length / 3);
  for (let v = 0; v < p.length / 3; v++) {
    const x = p[v * 3]!, y = p[v * 3 + 1]!, z = p[v * 3 + 2]!;
    const key = `${Math.floor((x - o.x) / cell)},${Math.floor((y - o.y) / cell)},${Math.floor((z - o.z) / cell)}`;
    let id = cells.get(key);
    if (id === undefined) {
      id = counts.length;
      cells.set(key, id);
      sums.push(0, 0, 0);
      counts.push(0);
    }
    sums[id * 3] = sums[id * 3]! + x;
    sums[id * 3 + 1] = sums[id * 3 + 1]! + y;
    sums[id * 3 + 2] = sums[id * 3 + 2]! + z;
    counts[id]!++;
    remap[v] = id;
  }
  const pos = new Float32Array(counts.length * 3);
  for (let i = 0; i < counts.length; i++) {
    pos[i * 3] = sums[i * 3]! / counts[i]!;
    pos[i * 3 + 1] = sums[i * 3 + 1]! / counts[i]!;
    pos[i * 3 + 2] = sums[i * 3 + 2]! / counts[i]!;
  }
  const idx: number[] = [];
  const seen = new Set<string>();
  for (let t = 0; t < m.index.length; t += 3) {
    const a = remap[m.index[t]!]!, b = remap[m.index[t + 1]!]!, c = remap[m.index[t + 2]!]!;
    if (a === b || b === c || a === c) continue;
    // drop exact duplicates (same three cells, same winding)
    const r = a < b ? (a < c ? `${a},${b},${c}` : `${c},${a},${b}`) : b < c ? `${b},${c},${a}` : `${c},${a},${b}`;
    if (seen.has(r)) continue;
    seen.add(r);
    idx.push(a, b, c);
  }
  return { positions: pos, index: Uint32Array.from(idx), sourceTriangles: m.sourceTriangles };
}

// ---------------------------------------------------------------------------
// flat-view silhouette
// ---------------------------------------------------------------------------

/** Convex hull (Andrew's monotone chain), counter-clockwise, no repeated end point. */
export function hull2D(pts: readonly [number, number][]): [number, number][] {
  if (pts.length < 3) return [...pts];
  const s = [...pts].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const cross = (o: [number, number], a: [number, number], b: [number, number]) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower: [number, number][] = [];
  for (const p of s) {
    while (lower.length >= 2 && cross(lower[lower.length - 2]!, lower[lower.length - 1]!, p) <= 0) lower.pop();
    lower.push(p);
  }
  const upper: [number, number][] = [];
  for (let i = s.length - 1; i >= 0; i--) {
    const p = s[i]!;
    while (upper.length >= 2 && cross(upper[upper.length - 2]!, upper[upper.length - 1]!, p) <= 0) upper.pop();
    upper.push(p);
  }
  lower.pop();
  upper.pop();
  return lower.concat(upper);
}

/**
 * Outline of the placed mesh in a flat view (Top: x,y; Front: x,z; machine coords): the upper and
 * lower envelope over `bins` slices along X, sampled along every triangle edge. Steps along X (a
 * stem on a flange) keep their shape; holes and undercuts across the view fill in, which is the
 * honest "where is the part" answer at bed scale. Capped at `maxTriangles` (sampled beyond that).
 */
export function silhouette(m: Pick<MeshData, "positions" | "index">, matrix: Mat4, view: "top" | "front", bins = 160, maxTriangles = 60000): [number, number][] {
  const p = m.positions;
  const nv = p.length / 3;
  const u = new Float64Array(nv), v = new Float64Array(nv);
  let u0 = Infinity, u1 = -Infinity;
  for (let i = 0; i < nv; i++) {
    const [x, y, z] = apply(matrix, p[i * 3]!, p[i * 3 + 1]!, p[i * 3 + 2]!);
    u[i] = x;
    v[i] = view === "top" ? y : z;
    if (x < u0) u0 = x;
    if (x > u1) u1 = x;
  }
  if (!Number.isFinite(u0)) return [];
  if (u1 - u0 < 1e-9) {
    // edge-on: a vertical line
    let lo = Infinity, hi = -Infinity;
    for (let i = 0; i < nv; i++) {
      lo = Math.min(lo, v[i]!);
      hi = Math.max(hi, v[i]!);
    }
    return [[u0, lo], [u0, hi]];
  }
  const w = (u1 - u0) / bins;
  const lo = new Float64Array(bins).fill(Infinity), hi = new Float64Array(bins).fill(-Infinity);
  const put = (uu: number, vv: number) => {
    const b = Math.min(bins - 1, Math.max(0, Math.floor((uu - u0) / w)));
    if (vv < lo[b]!) lo[b] = vv;
    if (vv > hi[b]!) hi[b] = vv;
  };
  const edge = (a: number, b: number) => {
    const ua = u[a]!, va = v[a]!, ub = u[b]!, vb = v[b]!;
    const n = Math.min(bins, Math.ceil(Math.abs(ub - ua) / w));
    for (let k = 0; k <= n; k++) {
      const t = n === 0 ? 0 : k / n;
      put(ua + (ub - ua) * t, va + (vb - va) * t);
    }
  };
  const idx = m.index;
  const tris = idx.length / 3;
  const step = Math.max(1, Math.ceil(tris / maxTriangles));
  for (let t = 0; t < tris; t += step) {
    const a = idx[t * 3]!, b = idx[t * 3 + 1]!, c = idx[t * 3 + 2]!;
    edge(a, b);
    edge(b, c);
    edge(c, a);
  }
  const top: [number, number][] = [], bottom: [number, number][] = [];
  for (let b = 0; b < bins; b++) {
    if (hi[b]! < lo[b]!) continue; // nothing in this slice (separate bodies): bridge it
    const uc = b === 0 ? u0 : b === bins - 1 ? u1 : u0 + (b + 0.5) * w;
    top.push([uc, hi[b]!]);
    bottom.push([uc, lo[b]!]);
  }
  return [...top, ...bottom.reverse()];
}
