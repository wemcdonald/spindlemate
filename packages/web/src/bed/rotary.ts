/**
 * The rotary (4th axis) module on the bed: a schematic of our own design (base plate and rails
 * along X, headstock with a 3-jaw chuck on the left, tailstock with a live centre on the right, the
 * axis line), placed at the resolved axis. Sizes are approximate and live in Settings → Machine.
 * Pure: no React, no three.js.
 *
 * Rotation: A turns about +X through (axisY, axisZ). The part turns +A by the right-hand rule
 * (Carvera Controller's convention, CNC.py:506-508; unverified on hardware).
 */
import type { ResolvedRotary, Vec3 } from "@spindlemate/protocol";

export interface RotaryDims {
  /** Base plate length along X, from the back of the headstock. */
  baseLength: number;
  /** Base plate width (Y). */
  baseWidth: number;
  /** Axis height above the bottom of the base plate. */
  axisHeight: number;
  /** Headstock body length (X), ending at the chuck's back face (headX). */
  headLength: number;
  chuckDiameter: number;
  chuckLength: number;
  /** Tailstock body length (X). */
  tailLength: number;
  /** Fallback positions when nothing better is known. */
  headX: number;
  axisY: number;
  axisZ: number;
}

/**
 * Approximate defaults. Footprint after Carvera Controller's Z1 map (base 263 × 102.5, head 50,
 * chuck Ø50; CNC.py:293-301, main.py:5949); positions from configZ1.default (anchor1 + rotation
 * offsets) and the demo setup's axis height. Not measured from a real module.
 */
export const DEFAULT_ROTARY_DIMS: RotaryDims = {
  baseLength: 263,
  baseWidth: 100,
  axisHeight: 50,
  headLength: 50,
  chuckDiameter: 56,
  chuckLength: 30,
  tailLength: 48,
  headX: -180.4,
  axisY: -108.8,
  axisZ: -56,
};

export type RotaryRole = "base" | "rail" | "head" | "chuck" | "jaw" | "tail" | "centre";

/** Axis-aligned box (machine coords). */
export interface RotaryBox {
  kind: "box";
  role: RotaryRole;
  min: Vec3;
  max: Vec3;
}

/** Cylinder or cone on the rotary axis, from x0 to x1 (radius r0 at x0, r1 at x1). */
export interface RotaryCyl {
  kind: "cyl";
  role: RotaryRole;
  x0: number;
  x1: number;
  r0: number;
  r1: number;
}

/** A chuck jaw: a block from radius r0 to r1, `width` wide, at `angleDeg` about the axis. */
export interface RotaryJaw {
  kind: "jaw";
  role: "jaw";
  x0: number;
  x1: number;
  r0: number;
  r1: number;
  width: number;
  angleDeg: number;
}

export type RotaryPrim = RotaryBox | RotaryCyl | RotaryJaw;

export interface RotaryScene {
  resolved: ResolvedRotary;
  dims: RotaryDims;
  /** Machine A (deg): the chuck turns with it. */
  machineA: number;
  /** Work A (deg) of the setup: the part model and a rotary toolpath turn with it. */
  workA: number;
  /** Static parts plus the jaws at machineA. */
  prims: RotaryPrim[];
  /** Axis line from the back of the headstock to the end of the base. */
  axis: { x0: number; x1: number; y: number; z: number };
}

/** Jaw grip radius: the mounted bar's radius, else a third of the chuck. */
function gripRadius(r: ResolvedRotary, d: RotaryDims): number {
  const chuckR = d.chuckDiameter / 2;
  const bar = r.stock ? r.stock.diameter / 2 : chuckR / 3;
  return Math.min(Math.max(bar, 2), chuckR * 0.85);
}

export function rotaryPrims(r: ResolvedRotary, d: RotaryDims, machineA: number): RotaryPrim[] {
  const y = r.axisY, z = r.axisZ, hx = r.headX;
  const xBack = hx - d.headLength;
  const xEnd = xBack + d.baseLength;
  const zBottom = z - d.axisHeight;
  const plate = Math.min(10, d.axisHeight * 0.2);
  const w2 = d.baseWidth / 2;
  const chuckR = d.chuckDiameter / 2;
  const headTop = z + chuckR + 6;
  const out: RotaryPrim[] = [
    { kind: "box", role: "base", min: { x: xBack, y: y - w2, z: zBottom }, max: { x: xEnd, y: y + w2, z: zBottom + plate } },
    // two rails the tailstock slides on
    { kind: "box", role: "rail", min: { x: hx, y: y - w2 * 0.6 - 4, z: zBottom + plate }, max: { x: xEnd, y: y - w2 * 0.6 + 4, z: zBottom + plate + 5 } },
    { kind: "box", role: "rail", min: { x: hx, y: y + w2 * 0.6 - 4, z: zBottom + plate }, max: { x: xEnd, y: y + w2 * 0.6 + 4, z: zBottom + plate + 5 } },
    // headstock (motor + drive) box
    { kind: "box", role: "head", min: { x: xBack, y: y - w2 * 0.85, z: zBottom + plate }, max: { x: hx, y: y + w2 * 0.85, z: headTop } },
    { kind: "cyl", role: "chuck", x0: hx, x1: hx + d.chuckLength, r0: chuckR, r1: chuckR },
  ];
  // three jaws on the chuck's front face, gripping the bar
  const grip = gripRadius(r, d);
  const jawLen = Math.min(12, d.chuckLength * 0.5);
  for (let k = 0; k < 3; k++) {
    out.push({ kind: "jaw", role: "jaw", x0: hx + d.chuckLength - 2, x1: hx + d.chuckLength + jawLen, r0: grip, r1: Math.max(grip + 4, chuckR * 0.95), width: Math.max(6, chuckR * 0.32), angleDeg: machineA + 90 + k * 120 });
  }
  // tailstock at the far end of the rails, with a live centre pointing back along the axis
  const tx1 = xEnd - 4, tx0 = tx1 - d.tailLength;
  const tw = Math.min(w2 * 0.8, 24);
  out.push({ kind: "box", role: "tail", min: { x: tx0, y: y - tw, z: zBottom + plate }, max: { x: tx1, y: y + tw, z: z + 14 } });
  out.push({ kind: "cyl", role: "centre", x0: tx0 - 16, x1: tx0, r0: 0.6, r1: 7 });
  return out;
}

export function buildRotaryScene(resolved: ResolvedRotary, dims: RotaryDims, machineA: number | undefined, workA: number | undefined): RotaryScene {
  const mA = Number.isFinite(machineA) ? (machineA as number) : 0;
  const wA = Number.isFinite(workA) ? (workA as number) : mA;
  const xBack = resolved.headX - dims.headLength;
  return {
    resolved,
    dims,
    machineA: mA,
    workA: wA,
    prims: rotaryPrims(resolved, dims, mA),
    axis: { x0: xBack, x1: xBack + dims.baseLength, y: resolved.axisY, z: resolved.axisZ },
  };
}

// ---------------------------------------------------------------------------
// projection for the Top (XY) and Front (XZ) views
// ---------------------------------------------------------------------------

export type FlatAxis = "y" | "z";

/** Corners of a jaw's cross-section (in the YZ plane) at its angle. */
function jawCorners(j: RotaryJaw, ay: number, az: number): [number, number][] {
  const t = (j.angleDeg * Math.PI) / 180;
  const c = Math.cos(t), s = Math.sin(t);
  const h = j.width / 2;
  const pts: [number, number][] = [];
  for (const [r, w] of [[j.r0, -h], [j.r0, h], [j.r1, h], [j.r1, -h]] as const) {
    // radial direction (c, s), tangential (-s, c)
    pts.push([ay + r * c - w * s, az + r * s + w * c]);
  }
  return pts;
}

/** Extent of a primitive across the view's vertical axis (Y for Top, Z for Front), machine coords. */
export function primExtent(p: RotaryPrim, ax: FlatAxis, axisY: number, axisZ: number): { x0: number; x1: number; v0: number; v1: number } {
  if (p.kind === "box") return { x0: p.min.x, x1: p.max.x, v0: p.min[ax], v1: p.max[ax] };
  const c = ax === "y" ? axisY : axisZ;
  if (p.kind === "cyl") {
    const r = Math.max(p.r0, p.r1);
    return { x0: Math.min(p.x0, p.x1), x1: Math.max(p.x0, p.x1), v0: c - r, v1: c + r };
  }
  const vs = jawCorners(p, axisY, axisZ).map(([y, z]) => (ax === "y" ? y : z));
  return { x0: p.x0, x1: p.x1, v0: Math.min(...vs), v1: Math.max(...vs) };
}

/** Extent of the whole module in a flat view (machine coords). */
export function rotaryExtent(r: RotaryScene, ax: FlatAxis): { x0: number; x1: number; v0: number; v1: number } {
  let x0 = Infinity, x1 = -Infinity, v0 = Infinity, v1 = -Infinity;
  for (const p of r.prims) {
    const e = primExtent(p, ax, r.resolved.axisY, r.resolved.axisZ);
    x0 = Math.min(x0, e.x0);
    x1 = Math.max(x1, e.x1);
    v0 = Math.min(v0, e.v0);
    v1 = Math.max(v1, e.v1);
  }
  return { x0, x1, v0, v1 };
}

/** A jaw faces the viewer (Top looks down from +Z, Front from -Y); far-side jaws are hidden by the bar. */
export function jawFacesViewer(j: RotaryJaw, ax: FlatAxis): boolean {
  const t = (j.angleDeg * Math.PI) / 180;
  // radial direction is (cos t, sin t) in (Y, Z): Top sees +Z (sin t > 0), Front sees -Y (cos t < 0)
  const toward = ax === "y" ? Math.sin(t) : -Math.cos(t);
  return toward > -0.2;
}

// ---------------------------------------------------------------------------
// rotation about the axis
// ---------------------------------------------------------------------------

/** Rotate (y, z) about (cy, cz) by `deg` (right-hand about +X). */
export function rotYZ(y: number, z: number, cy: number, cz: number, deg: number): [number, number] {
  const t = (deg * Math.PI) / 180;
  const c = Math.cos(t), s = Math.sin(t);
  const dy = y - cy, dz = z - cz;
  return [cy + dy * c - dz * s, cz + dy * s + dz * c];
}

/** Rotate interleaved xyz positions about the axis by `deg` (new array). */
export function rotatePositions(src: Float32Array, cy: number, cz: number, deg: number): Float32Array {
  const out = new Float32Array(src.length);
  const t = (deg * Math.PI) / 180;
  const c = Math.cos(t), s = Math.sin(t);
  for (let i = 0; i < src.length; i += 3) {
    const dy = src[i + 1]! - cy, dz = src[i + 2]! - cz;
    out[i] = src[i]!;
    out[i + 1] = cy + dy * c - dz * s;
    out[i + 2] = cz + dy * s + dz * c;
  }
  return out;
}

export interface WrappedSegments {
  positions: Float32Array;
  kinds: Uint8Array;
  lines: Uint32Array;
  /** wrapped segment -> source segment */
  source: Uint32Array;
}

/**
 * Wrap a rotary toolpath around the axis: each segment point at work angle a maps into the part's
 * own frame (work A = 0) by rotating it by -a. Segments that turn more than `stepDeg` are split so
 * a helix reads as a helix. `positions` are machine coords (already placed).
 */
export function wrapSegments(positions: Float32Array, kinds: Uint8Array, lines: Uint32Array, angles: Float32Array, cy: number, cz: number, stepDeg = 4, maxSegments = 2_000_000): WrappedSegments {
  const n = kinds.length;
  let total = 0;
  const parts = new Uint32Array(n);
  for (let s = 0; s < n; s++) {
    const k = Math.max(1, Math.ceil(Math.abs(angles[s * 2 + 1]! - angles[s * 2]!) / stepDeg));
    parts[s] = k;
    total += k;
  }
  // cap the work on huge files: coarser steps rather than running out of memory
  const scale = total > maxSegments ? total / maxSegments : 1;
  if (scale > 1) {
    total = 0;
    for (let s = 0; s < n; s++) {
      parts[s] = Math.max(1, Math.floor(parts[s]! / scale));
      total += parts[s]!;
    }
  }
  const out = new Float32Array(total * 6);
  const ok = new Uint8Array(total);
  const ol = new Uint32Array(total);
  const src = new Uint32Array(total);
  let w = 0;
  const put = (x: number, y: number, z: number, a: number, o: number) => {
    const [ry, rz] = rotYZ(y, z, cy, cz, -a);
    out[o] = x;
    out[o + 1] = ry;
    out[o + 2] = rz;
  };
  for (let s = 0; s < n; s++) {
    const b = s * 6;
    const x0 = positions[b]!, y0 = positions[b + 1]!, z0 = positions[b + 2]!;
    const x1 = positions[b + 3]!, y1 = positions[b + 4]!, z1 = positions[b + 5]!;
    const a0 = angles[s * 2]!, a1 = angles[s * 2 + 1]!;
    const k = parts[s]!;
    for (let i = 0; i < k; i++) {
      const t0 = i / k, t1 = (i + 1) / k;
      put(x0 + (x1 - x0) * t0, y0 + (y1 - y0) * t0, z0 + (z1 - z0) * t0, a0 + (a1 - a0) * t0, w * 6);
      put(x0 + (x1 - x0) * t1, y0 + (y1 - y0) * t1, z0 + (z1 - z0) * t1, a0 + (a1 - a0) * t1, w * 6 + 3);
      ok[w] = kinds[s]!;
      ol[w] = lines[s]!;
      src[w] = s;
      w++;
    }
  }
  return { positions: out, kinds: ok, lines: ol, source: src };
}
