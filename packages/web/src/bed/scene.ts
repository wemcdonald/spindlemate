/**
 * Bed scene model: one description of what sits on the bed, in MACHINE coordinates, shared by the
 * Top/Front SVG views and the 3D view. Pure (no React, no DOM) so it can be unit-tested.
 *
 * Built from: the travel envelope (safety settings), the live tool position, WCS origins
 * (`$#` offsets when seen, else the active origin derived as mpos − wpos), stock (a measured
 * setup when one exists, else inferred from probe contacts), the moves of pending/active plans
 * (each step's G-code run through @spindlemate/gcode from the live position), probe hits, the loaded file's
 * toolpath (work coords, placed at the active origin) and anything outside the travel envelope.
 * Plus, when they apply: the rotary module (bed/rotary.ts; a rotary file's toolpath is wrapped
 * around its axis) and the part's 3D model placement (bed/model.ts).
 */
import { Interpreter, type InitialState, type Move, type WcsName as GWcsName } from "@spindlemate/gcode";
import type { CapturedValue, Plan, StockModel, Verdict, Vec3, WcsName, WcsOffset } from "@spindlemate/protocol";
import { wrapSegments, type RotaryScene } from "./rotary.ts";
import type { Mat4 } from "./model.ts";

export interface Envelope {
  min: Vec3;
  max: Vec3;
}

export interface Polyline3 {
  /** segment pairs [x0,y0,z0, x1,y1,z1, ...] */
  positions: Float32Array;
  kinds: Uint8Array;
  lines: Uint32Array;
  /** work A at each segment endpoint (rotary files), see @spindlemate/gcode Polyline */
  angles: Float32Array | undefined;
}

export type MoveClass = "rapid" | "feed" | "probe";

export interface PlanMove {
  planId: string;
  step: number;
  verdict: Verdict;
  kind: MoveClass;
  /** machine-coordinate points, from first to last (2 for a line, more for arcs) */
  points: Vec3[];
  /** predicted from the classifier's endpoint, not modelled move by move */
  predicted: boolean;
  /** some point lies outside the travel envelope */
  out: boolean;
}

export interface Origin {
  name: string;
  /** machine position of the work zero (XY), Z includes the tool offset for the active WCS */
  pos: Vec3;
  active: boolean;
  /** derived from mpos − wpos (no `$#` reading seen) */
  derived: boolean;
}

export interface StockShape {
  model: StockModel;
  /** guessed from probe contacts rather than a measured setup */
  inferred: boolean;
  /** the bottom isn't known (inferred stock): views draw it shallow and dashed */
  bottomKnown: boolean;
}

export interface ProbeHit {
  pos: Vec3;
  label: string | undefined;
  source: "plan" | "console";
}

export interface PlacedToolpath {
  /** machine coordinates (work + origin) */
  positions: Float32Array;
  kinds: Uint8Array;
  lines: Uint32Array;
  /** work -> machine translation used */
  offset: Vec3;
  /** origin wasn't known, so the path is drawn at work coordinates as-is */
  unplaced: boolean;
  /** segments with an endpoint outside the envelope */
  outSegments: number;
  /** indices of segments outside the envelope (capped) */
  outIndex: Uint32Array;
  bounds: Envelope | undefined;
  /**
   * A rotary file wrapped around the axis: positions are in the part's frame at work A = 0 (views
   * turn them by the live work A). The envelope check above uses the unwrapped tool positions.
   */
  wrap: { axisY: number; axisZ: number } | undefined;
}

/** The part's 3D model on the bed (the mesh itself loads asynchronously, see model/load.ts). */
export interface ModelScene {
  partId: string;
  file: string;
  /** part HEAD, so a new commit re-fetches */
  version: string | undefined;
  /** model → machine at work A = 0 */
  matrix: Mat4;
  /** turn by `deg` about the rotary axis (rotary setups) */
  spin: { axisY: number; axisZ: number; deg: number } | undefined;
  /** why this model (setup / part default / picked in the Part tab) */
  why: string;
}

export type ZTone = "path" | "tool" | "warn" | "stock" | "faint" | "bad";

export interface ZMark {
  z: number;
  label: string;
  tone: ZTone;
}

export interface ToolMarker {
  pos: Vec3;
  number: number | undefined;
  tlo: number | undefined;
}

export interface BedScene {
  travel: Envelope;
  clearanceZ: number;
  tool: ToolMarker | undefined;
  origins: Origin[];
  stock: StockShape | undefined;
  planMoves: PlanMove[];
  probes: ProbeHit[];
  toolpath: PlacedToolpath | undefined;
  violations: { plan: number; toolpath: number };
  zMarks: ZMark[];
  rotary: RotaryScene | undefined;
  model: ModelScene | undefined;
}

export interface BedInput {
  travel: Envelope;
  clearanceZ: number;
  mpos: Vec3 | undefined;
  wpos: Vec3 | undefined;
  tool: number | undefined;
  tlo: number | undefined;
  wcsOffsets: Partial<Record<WcsName, WcsOffset>>;
  activeWcs: WcsName | undefined;
  /** measured stock from the active setup, when there is one */
  stock: StockModel | undefined;
  probeHits: readonly { x: number; y: number; z: number; at: number }[];
  plans: readonly Plan[];
  toolpath: Polyline3 | undefined;
  /** the rotary module when 4th-axis mode is on */
  rotary: RotaryScene | undefined;
  model: ModelScene | undefined;
}

const EPS = 1e-3;
const G_WCS: readonly GWcsName[] = ["G54", "G55", "G56", "G57", "G58", "G59"];

export const finite3 = (v: { x: number; y: number; z: number } | undefined): v is Vec3 =>
  v !== undefined && Number.isFinite(v.x) && Number.isFinite(v.y) && Number.isFinite(v.z);

export function inside(t: Envelope, x: number, y: number, z: number): boolean {
  return x >= t.min.x - EPS && x <= t.max.x + EPS && y >= t.min.y - EPS && y <= t.max.y + EPS && z >= t.min.z - EPS && z <= t.max.z + EPS;
}

// ---------------------------------------------------------------------------
// origins
// ---------------------------------------------------------------------------

/** Machine position of the active work zero incl. TLO (mpos − wpos), if both are known. */
export function activeOriginFromStatus(mpos: Vec3 | undefined, wpos: Vec3 | undefined): Vec3 | undefined {
  if (!finite3(mpos) || !finite3(wpos)) return undefined;
  return { x: mpos.x - wpos.x, y: mpos.y - wpos.y, z: mpos.z - wpos.z };
}

export function buildOrigins(input: Pick<BedInput, "mpos" | "wpos" | "tlo" | "wcsOffsets" | "activeWcs">): Origin[] {
  const active = input.activeWcs ?? "G54";
  const tlo = input.tlo ?? 0;
  const out: Origin[] = [];
  for (const [name, o] of Object.entries(input.wcsOffsets)) {
    if (!o || !G_WCS.includes(name as GWcsName)) continue;
    // `$#` lists every slot; untouched ones are all-zero, which would sit at the home corner.
    const isActive = name === active;
    if (!isActive && o.x === 0 && o.y === 0 && o.z === 0) continue;
    out.push({ name, pos: { x: o.x, y: o.y, z: o.z + (isActive ? tlo : 0) }, active: isActive, derived: false });
  }
  if (!out.some((o) => o.active)) {
    const d = activeOriginFromStatus(input.mpos, input.wpos);
    if (d) out.push({ name: active, pos: d, active: true, derived: true });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** work -> machine translation for the active WCS (incl. TLO), or undefined when unknown. */
export function activeOffset(input: Pick<BedInput, "mpos" | "wpos" | "tlo" | "wcsOffsets" | "activeWcs">): Vec3 | undefined {
  const d = activeOriginFromStatus(input.mpos, input.wpos);
  if (d) return d;
  const o = input.wcsOffsets[input.activeWcs ?? "G54"];
  return o ? { x: o.x, y: o.y, z: o.z + (input.tlo ?? 0) } : undefined;
}

// ---------------------------------------------------------------------------
// plan moves
// ---------------------------------------------------------------------------

export const isScenePlan = (p: Plan): boolean => p.status === "proposed" || p.status === "running" || p.status === "paused";

function classOf(m: Move): MoveClass {
  if (m.kind === "probe" || m.probe) return "probe";
  if (m.kind === "feed" || m.kind === "arc") return "feed";
  return "rapid";
}

function pointsOf(m: Move): Vec3[] {
  const pts: Vec3[] = [{ x: m.from.x, y: m.from.y, z: m.from.z }];
  if (m.path) {
    for (let i = 0; i + 2 < m.path.length; i += 4) pts.push({ x: m.path[i]!, y: m.path[i + 1]!, z: m.path[i + 2]! });
  } else {
    pts.push({ x: m.to.x, y: m.to.y, z: m.to.z });
  }
  return pts;
}

/**
 * Interpreter start state: live mpos, known offsets and the TLO, arranged so that
 * wcs[active] + toolOffset equals the live mpos − wpos when that's all we know.
 */
function initialState(input: BedInput, mpos: Vec3): InitialState {
  const active = (G_WCS as readonly string[]).includes(input.activeWcs ?? "G54") ? ((input.activeWcs ?? "G54") as GWcsName) : "G54";
  const tlo = input.tlo ?? 0;
  const wcs: Partial<Record<GWcsName, { x: number; y: number; z: number }>> = {};
  for (const w of G_WCS) {
    const o = input.wcsOffsets[w];
    if (o) wcs[w] = { x: o.x, y: o.y, z: o.z };
  }
  if (!wcs[active]) {
    const d = activeOriginFromStatus(input.mpos, input.wpos);
    if (d) wcs[active] = { x: d.x, y: d.y, z: d.z - tlo };
  }
  return { mpos: { x: mpos.x, y: mpos.y, z: mpos.z }, wcsOffsets: wcs, activeWcs: active, toolOffset: { z: tlo }, homed: true };
}

const same = (a: Vec3, b: Vec3): boolean => Math.abs(a.x - b.x) < EPS && Math.abs(a.y - b.y) < EPS && Math.abs(a.z - b.z) < EPS;

export function buildPlanMoves(input: BedInput): PlanMove[] {
  const out: PlanMove[] = [];
  const plans = input.plans.filter(isScenePlan).sort((a, b) => a.createdAt - b.createdAt);
  for (const plan of plans) {
    // a running/paused plan has already done its earlier steps: draw from the live position
    const first = plan.status === "proposed" ? 0 : (plan.current ?? 0);
    let pos: Vec3 | undefined = finite3(input.mpos) ? input.mpos : undefined;
    let it: Interpreter | undefined = pos ? new Interpreter(initialState(input, pos)) : undefined;
    for (const step of plan.steps) {
      if (step.index < first || step.status === "done" || step.status === "skipped") continue;
      const verdict = step.verdict.verdict;
      let drew = false;
      if (it) {
        for (const line of step.gcode) {
          const r = it.step(line);
          for (const m of r.moves) {
            const points = pointsOf(m);
            out.push({
              planId: plan.id,
              step: step.index,
              verdict,
              kind: classOf(m),
              points,
              predicted: false,
              out: points.some((p) => !inside(input.travel, p.x, p.y, p.z)),
            });
            drew = true;
          }
        }
        const s = it.state.mpos;
        pos = { x: s.x, y: s.y, z: s.z };
      }
      const end = step.verdict.predictedEnd;
      if (!drew && finite3(end) && (!pos || !same(pos, end))) {
        // the interpreter couldn't model it (or there was no start position): straight line to the
        // classifier's predicted endpoint, flagged as predicted
        const points = pos ? [pos, end] : [end, end];
        out.push({
          planId: plan.id,
          step: step.index,
          verdict,
          kind: "rapid",
          points,
          predicted: true,
          out: points.some((p) => !inside(input.travel, p.x, p.y, p.z)),
        });
        pos = end;
        it = new Interpreter(initialState(input, end));
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// probe hits, stock
// ---------------------------------------------------------------------------

function isVec3(v: CapturedValue["value"]): v is Vec3 {
  return typeof v === "object" && v !== null && "x" in v && "y" in v && "z" in v && finite3(v as Vec3);
}

export function buildProbes(input: Pick<BedInput, "plans" | "probeHits">): ProbeHit[] {
  const out: ProbeHit[] = [];
  const seen = (p: Vec3) => out.some((h) => same(h.pos, p));
  for (const plan of input.plans) {
    for (const r of Object.values(plan.results)) {
      if (isVec3(r.value)) {
        const v = r.value;
        if (!seen(v)) out.push({ pos: { x: v.x, y: v.y, z: v.z }, label: r.name, source: "plan" });
      }
    }
  }
  for (const h of input.probeHits.slice(-20)) {
    const p = { x: h.x, y: h.y, z: h.z };
    if (!seen(p)) out.push({ pos: p, label: undefined, source: "console" });
  }
  return out;
}

/** Latest numeric Z-like capture ("topZ", "stockTop"...) across plans, newest first. */
export function latestTopZ(plans: readonly Plan[]): { z: number; name: string } | undefined {
  let best: { at: number; z: number; name: string } | undefined;
  for (const p of plans) {
    for (const r of Object.values(p.results)) {
      if (typeof r.value !== "number" || !Number.isFinite(r.value)) continue;
      if (!/top|z$/i.test(r.name)) continue;
      if (!best || r.at > best.at) best = { at: r.at, z: r.value, name: r.name };
    }
  }
  return best ? { z: best.z, name: best.name } : undefined;
}

/**
 * Stock from the measured setup when given; otherwise a box spanning the probe contacts when they
 * spread in both X and Y (top = highest contact or the latest top-Z capture). A single contact
 * only gives a Z mark, never an invented outline.
 */
export function inferStock(input: Pick<BedInput, "stock" | "plans">, probes: readonly ProbeHit[]): StockShape | undefined {
  if (input.stock) return { model: input.stock, inferred: false, bottomKnown: true };
  if (probes.length < 2) return undefined;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity, top = -Infinity;
  for (const h of probes) {
    minX = Math.min(minX, h.pos.x);
    maxX = Math.max(maxX, h.pos.x);
    minY = Math.min(minY, h.pos.y);
    maxY = Math.max(maxY, h.pos.y);
    top = Math.max(top, h.pos.z);
  }
  if (maxX - minX < 2 || maxY - minY < 2) return undefined;
  const tz = latestTopZ(input.plans)?.z ?? top;
  return { model: { kind: "box", min: { x: minX, y: minY, z: tz - 10 }, max: { x: maxX, y: maxY, z: tz } }, inferred: true, bottomKnown: false };
}

export function stockBox(s: StockModel): Envelope {
  if (s.kind === "box") return { min: s.min, max: s.max };
  const r = s.diameter / 2;
  const o = s.origin;
  if (s.axis === "y") return { min: { x: o.x - r, y: o.y, z: o.z - r }, max: { x: o.x + r, y: o.y + s.length, z: o.z + r } };
  // x and rotary (A turns about X on the Z1)
  return { min: { x: o.x, y: o.y - r, z: o.z - r }, max: { x: o.x + s.length, y: o.y + r, z: o.z + r } };
}

// ---------------------------------------------------------------------------
// toolpath
// ---------------------------------------------------------------------------

const MAX_OUT_INDEX = 5000;

export function placeToolpath(tp: Polyline3, offset: Vec3 | undefined, travel: Envelope, wrapAxis?: { axisY: number; axisZ: number }): PlacedToolpath {
  const o = offset ?? { x: 0, y: 0, z: 0 };
  const src = tp.positions;
  const positions = new Float32Array(src.length);
  const outIdx: number[] = [];
  let outSegments = 0;
  let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (let i = 0; i < src.length; i += 3) {
    const x = src[i]! + o.x, y = src[i + 1]! + o.y, z = src[i + 2]! + o.z;
    positions[i] = x;
    positions[i + 1] = y;
    positions[i + 2] = z;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  for (let s = 0; s * 6 < positions.length; s++) {
    const b = s * 6;
    if (!inside(travel, positions[b]!, positions[b + 1]!, positions[b + 2]!) || !inside(travel, positions[b + 3]!, positions[b + 4]!, positions[b + 5]!)) {
      outSegments++;
      if (outIdx.length < MAX_OUT_INDEX) outIdx.push(s);
    }
  }
  const bounds = Number.isFinite(minX) ? { min: { x: minX, y: minY, z: minZ }, max: { x: maxX, y: maxY, z: maxZ } } : undefined;
  const placed: PlacedToolpath = { positions, kinds: tp.kinds, lines: tp.lines, offset: o, unplaced: offset === undefined, outSegments, outIndex: Uint32Array.from(outIdx), bounds, wrap: undefined };
  return tp.angles && wrapAxis ? wrapPlaced(placed, tp.angles, wrapAxis) : placed;
}

/** Wrap a placed rotary toolpath around the axis (segments split by angle); out-of-travel stays from the real tool positions. */
function wrapPlaced(tp: PlacedToolpath, angles: Float32Array, axis: { axisY: number; axisZ: number }): PlacedToolpath {
  const w = wrapSegments(tp.positions, tp.kinds, tp.lines, angles, axis.axisY, axis.axisZ);
  const out = new Set(tp.outIndex);
  const outIdx: number[] = [];
  for (let s = 0; s < w.source.length && outIdx.length < MAX_OUT_INDEX; s++) if (out.has(w.source[s]!)) outIdx.push(s);
  let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  const p = w.positions;
  for (let i = 0; i < p.length; i += 3) {
    minX = Math.min(minX, p[i]!);
    maxX = Math.max(maxX, p[i]!);
    minY = Math.min(minY, p[i + 1]!);
    maxY = Math.max(maxY, p[i + 1]!);
    minZ = Math.min(minZ, p[i + 2]!);
    maxZ = Math.max(maxZ, p[i + 2]!);
  }
  const bounds = Number.isFinite(minX) ? { min: { x: minX, y: minY, z: minZ }, max: { x: maxX, y: maxY, z: maxZ } } : tp.bounds;
  return { ...tp, positions: p, kinds: w.kinds, lines: w.lines, outIndex: Uint32Array.from(outIdx), bounds, wrap: axis };
}

/** Index of the first segment whose source line is beyond `playedLine` (segments are in file order). */
export function playedSplit(lines: Uint32Array, playedLine: number | undefined): number {
  if (playedLine === undefined) return 0;
  let lo = 0, hi = lines.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (lines[mid]! <= playedLine) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

// ---------------------------------------------------------------------------
// Z gauge
// ---------------------------------------------------------------------------

export function buildZMarks(scene: Omit<BedScene, "zMarks" | "violations">, topZ: { z: number; name: string } | undefined): ZMark[] {
  const marks: ZMark[] = [{ z: scene.clearanceZ, label: "clear", tone: "path" }];
  if (scene.tool) marks.push({ z: scene.tool.pos.z, label: "tool", tone: "tool" });
  const probeTargets = scene.planMoves.filter((m) => m.kind === "probe").map((m) => m.points[m.points.length - 1]!.z);
  if (probeTargets.length > 0) marks.push({ z: Math.min(...probeTargets), label: "probe", tone: "warn" });
  if (scene.stock) marks.push({ z: stockBox(scene.stock.model).max.z, label: scene.stock.inferred ? "stock?" : "stock", tone: "stock" });
  else if (topZ) marks.push({ z: topZ.z, label: topZ.name, tone: "stock" });
  const planMin = scene.planMoves.reduce((m, mv) => Math.min(m, ...mv.points.map((p) => p.z)), Infinity);
  if (Number.isFinite(planMin) && planMin < scene.travel.min.z - EPS) marks.push({ z: planMin, label: "below travel", tone: "bad" });
  marks.push({ z: scene.travel.min.z, label: "floor", tone: "faint" });
  return marks;
}

// ---------------------------------------------------------------------------
// whole scene
// ---------------------------------------------------------------------------

export function buildScene(input: BedInput): BedScene {
  const tool: ToolMarker | undefined = finite3(input.mpos) ? { pos: input.mpos, number: input.tool, tlo: input.tlo } : undefined;
  const origins = buildOrigins(input);
  const planMoves = buildPlanMoves(input);
  const probes = buildProbes(input);
  const stock = inferStock(input, probes);
  const wrap = input.rotary ? { axisY: input.rotary.resolved.axisY, axisZ: input.rotary.resolved.axisZ } : undefined;
  const toolpath = input.toolpath ? placeToolpath(input.toolpath, activeOffset(input), input.travel, wrap) : undefined;
  const base = { travel: input.travel, clearanceZ: input.clearanceZ, tool, origins, stock, planMoves, probes, toolpath, rotary: input.rotary, model: input.model };
  return {
    ...base,
    violations: { plan: planMoves.filter((m) => m.out).length, toolpath: toolpath?.outSegments ?? 0 },
    zMarks: buildZMarks(base, latestTopZ(input.plans)),
  };
}
