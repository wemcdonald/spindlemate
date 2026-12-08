/**
 * Auto-leveling on the Z1, the way Makera Studio does it: one firmware macro,
 * `M495 X Y A B I J H` (ATCHandler.cpp), which probes an I x J grid over A x B mm from the work
 * position X,Y with `G32 R1` (CartGridStrategy.cpp) and then turns on Z compensation for every
 * move after it. Studio queues it with `buffer` just before `play`, so it runs before the file's
 * first line.
 *
 * What the firmware does that callers must know:
 * - Grid heights are relative to the first point (X,Y): Z zero has to be set there, or every cut
 *   is off by the surface height difference between the Z-zero point and that corner.
 * - Compensation stays on after the file ends, until `M370` or a reset. The status line carries
 *   `|O:<max delta>` while it is on.
 * - Outside the grid the offset is 0 (not clamped to the edge).
 * - If a cutter is in the spindle, M495 changes to the probe first (on the Z1: a manual change,
 *   then a measure) and leaves the probe in. The file's own M6 brings the cutter back.
 * - Without homing, M495 skips leveling silently.
 */
import type { MachineStatus } from "./status.js";

/** Work-coordinate rectangle the grid covers: its first corner and its size, mm. */
export interface LevelingArea {
  x: number;
  y: number;
  width: number;
  depth: number;
}

export interface LevelingGridSpec {
  /** Points along X and Y, each at least 2. */
  xPoints: number;
  yPoints: number;
  /** Height above the surface the probe travels at between points, mm. */
  height: number;
}

export const LEVELING_DEFAULTS: LevelingGridSpec = { xPoints: 5, yPoints: 5, height: 5 };
/** The firmware's grid when config.txt doesn't set `leveling-strategy.rectangular-grid.size`. */
export const FIRMWARE_DEFAULT_GRID_SIZE = 7;
export const LEVELING_MIN_SIZE_MM = 1;
export const LEVELING_MAX_HEIGHT_MM = 20;

export interface LevelingCommandOptions extends LevelingGridSpec {
  /** Also probe Z at the first corner and set the active work origin's Z zero there (M495 O0 F0). */
  zeroZ: boolean;
}

/** Thrown for a grid the firmware would refuse or that makes no sense. */
export class LevelingSpecError extends Error {}

function n(v: number): string {
  // M495 parses plain decimals; 3 places is finer than the machine's resolution.
  const s = (Math.round(v * 1000) / 1000).toFixed(3).replace(/0+$/, "").replace(/\.$/, "");
  return s === "-0" ? "0" : s;
}

/**
 * Check a grid against the firmware's limits. `maxPoints` is the configured grid's point count
 * (size x size), which the firmware won't exceed.
 */
export function checkLevelingSpec(area: LevelingArea, spec: LevelingGridSpec, maxPoints: number): void {
  for (const [k, v] of [["x", area.x], ["y", area.y], ["width", area.width], ["depth", area.depth], ["height", spec.height]] as const) {
    if (!Number.isFinite(v)) throw new LevelingSpecError(`${k} must be a number`);
  }
  if (area.width < LEVELING_MIN_SIZE_MM || area.depth < LEVELING_MIN_SIZE_MM) {
    throw new LevelingSpecError(`The area is ${n(area.width)} x ${n(area.depth)} mm; both sides must be at least ${LEVELING_MIN_SIZE_MM} mm`);
  }
  for (const [k, v] of [["xPoints", spec.xPoints], ["yPoints", spec.yPoints]] as const) {
    if (!Number.isInteger(v) || v < 2) throw new LevelingSpecError(`${k} must be a whole number, at least 2`);
  }
  if (spec.xPoints * spec.yPoints > maxPoints) {
    throw new LevelingSpecError(`${spec.xPoints} x ${spec.yPoints} = ${spec.xPoints * spec.yPoints} points is more than the machine's grid holds (${maxPoints})`);
  }
  if (spec.height < 0.1 || spec.height > LEVELING_MAX_HEIGHT_MM) {
    throw new LevelingSpecError(`height must be between 0.1 and ${LEVELING_MAX_HEIGHT_MM} mm`);
  }
}

/**
 * The M495 line: Z probe at the corner (optional), the grid, then back to the corner at clearance
 * (`P1`), so the next move doesn't start from probe height.
 */
export function levelingCommand(area: LevelingArea, opts: LevelingCommandOptions): string {
  const zero = opts.zeroZ ? " O0 F0" : "";
  return `M495 X${n(area.x)} Y${n(area.y)}${zero} A${n(area.width)} B${n(area.depth)} I${opts.xPoints} J${opts.yPoints} H${n(opts.height)} P1`;
}

/** The grid letters of an M495 line, or undefined if it doesn't level. */
export function parseLevelingCommand(line: string): { area: LevelingArea; spec: LevelingGridSpec; zeroZ: boolean } | undefined {
  const t = line.trim().replace(/^buffer\s+/i, "");
  if (!/^M0*495(?![.\d])/i.test(t)) return undefined;
  const w: Record<string, number> = {};
  for (const m of t.slice(t.search(/495/) + 3).matchAll(/([A-Z])\s*(-?\d*\.?\d+)/gi)) w[m[1]!.toUpperCase()] = Number(m[2]);
  const { X, Y, A, B, I, J, H } = w;
  if (X === undefined || Y === undefined || A === undefined || B === undefined || I === undefined || J === undefined || H === undefined) return undefined;
  return { area: { x: X, y: Y, width: A, depth: B }, spec: { xPoints: I, yPoints: J, height: H }, zeroZ: w["O"] !== undefined };
}

/**
 * While the firmware's leveling is on, status `|O:` carries the grid's range (highest minus lowest
 * point, mm: `set_max_delta` after G32). Undefined = off.
 */
export function levelingMaxDelta(st: MachineStatus | undefined): number | undefined {
  const o = st?.raw["O"];
  if (o === undefined) return undefined;
  const v = Number(o.split(",")[0]);
  return Number.isFinite(v) ? v : undefined;
}

// ---------------------------------------------------------------------------
// The grid the firmware reports while probing

export interface LevelingSample {
  /** Machine X, Y of the point. */
  x: number;
  y: number;
  /** Surface height relative to the first point, mm (+ = higher). */
  z: number;
}

export type LevelingGridStatus = "probing" | "done" | "failed";

export interface LevelingGrid {
  status: LevelingGridStatus;
  startedAt: number;
  finishedAt: number | undefined;
  /** Grid size the firmware announced. */
  xPoints: number | undefined;
  yPoints: number | undefined;
  height: number | undefined;
  /** First corner in machine coordinates and the size, from `Probe start ht: ...`. */
  startMachine: { x: number; y: number } | undefined;
  size: { width: number; depth: number } | undefined;
  /** The work area asked for, when this controller sent the M495. */
  area: LevelingArea | undefined;
  /** Work origin the area is in (the active WCS when it was sent). */
  wcs: string | undefined;
  samples: LevelingSample[];
  /** `Max deviation between highest and lowest`. */
  range: number | undefined;
  /** `Max deviation from zero`. */
  maxFromStart: number | undefined;
  /** Why it failed, in the firmware's words. */
  message: string | undefined;
  /** A file it was run for (buffered before play). */
  file: string | undefined;
}

export function emptyGrid(at: number, extra: Partial<LevelingGrid> = {}): LevelingGrid {
  return {
    status: "probing",
    startedAt: at,
    finishedAt: undefined,
    xPoints: undefined,
    yPoints: undefined,
    height: undefined,
    startMachine: undefined,
    size: undefined,
    area: undefined,
    wcs: undefined,
    samples: [],
    range: undefined,
    maxFromStart: undefined,
    message: undefined,
    file: undefined,
    ...extra,
  };
}

/** One console line from the firmware's leveling, classified. */
export type LevelingLine =
  | { kind: "begin"; xPoints: number; yPoints: number; height: number }
  | { kind: "start"; height: number; x: number; y: number; width: number; depth: number; xPoints: number; yPoints: number }
  | { kind: "sample"; sample: LevelingSample }
  | { kind: "maxFromStart"; value: number }
  | { kind: "range"; value: number }
  | { kind: "done" }
  | { kind: "failed"; message: string }
  | { kind: "cleared" };

const NUM = "(-?\\d+(?:\\.\\d+)?)";
const RE = {
  begin: new RegExp(`^Auto leveling, grid: (\\d+) \\* (\\d+) height: ${NUM}`, "i"),
  start: new RegExp(`^Probe start ht: ${NUM} mm, start MCS x,y: ${NUM},${NUM}, rectangular bed width,height in mm: ${NUM},${NUM}, grid size: (\\d+)x(\\d+)`, "i"),
  sample: new RegExp(`^DEBUG: X${NUM}, Y${NUM}, Z${NUM}`, "i"),
  maxFromStart: new RegExp(`^Max deviation from zero: ${NUM}`, "i"),
  range: new RegExp(`^Max deviation between highest and lowest: ${NUM}`, "i"),
};
const FAILED = [
  /^Probe failed to complete/i,
  /^Finding bed failed/i,
  /^ERROR: Probe Size cannot be 0/i,
  /^Grid size \(.*\) bigger than configured/i,
  /^In only_by_two_corners mode all XYAB parameters needed/i,
  /^ALARM: Can not do Automatic work in laser mode/i,
];

export function parseLevelingLine(line: string): LevelingLine | undefined {
  const t = line.trim();
  let m = RE.begin.exec(t);
  if (m) return { kind: "begin", xPoints: Number(m[1]), yPoints: Number(m[2]), height: Number(m[3]) };
  m = RE.start.exec(t);
  if (m) return { kind: "start", height: Number(m[1]), x: Number(m[2]), y: Number(m[3]), width: Number(m[4]), depth: Number(m[5]), xPoints: Number(m[6]), yPoints: Number(m[7]) };
  m = RE.sample.exec(t);
  if (m) return { kind: "sample", sample: { x: Number(m[1]), y: Number(m[2]), z: Number(m[3]) } };
  m = RE.maxFromStart.exec(t);
  if (m) return { kind: "maxFromStart", value: Number(m[1]) };
  m = RE.range.exec(t);
  if (m) return { kind: "range", value: Number(m[1]) };
  if (/^Probe completed\.?$/i.test(t)) return { kind: "done" };
  if (/^grid cleared and disabled/i.test(t)) return { kind: "cleared" };
  if (FAILED.some((r) => r.test(t))) return { kind: "failed", message: t };
  return undefined;
}

/** Fold one parsed line into a grid being probed. Returns the new grid (never mutates). */
export function applyLevelingLine(g: LevelingGrid, l: LevelingLine, at: number): LevelingGrid {
  switch (l.kind) {
    case "begin":
      return { ...g, xPoints: l.xPoints, yPoints: l.yPoints, height: l.height };
    case "start":
      return { ...g, height: l.height, startMachine: { x: l.x, y: l.y }, size: { width: l.width, depth: l.depth }, xPoints: l.xPoints, yPoints: l.yPoints };
    case "sample":
      return { ...g, samples: [...g.samples, l.sample] };
    case "maxFromStart":
      return { ...g, maxFromStart: l.value };
    case "range":
      return { ...g, range: l.value };
    case "done":
      return { ...g, status: "done", finishedAt: at };
    case "failed":
      return { ...g, status: "failed", finishedAt: at, message: l.message };
    case "cleared":
      return g;
  }
}

/** What the controller knows about leveling right now. */
export interface LevelingState {
  /** Compensation is on (status `|O:`). */
  active: boolean;
  /** The active grid's range (highest minus lowest point) the firmware reports while on, mm. */
  maxDelta: number | undefined;
  /** The last grid probed while this server watched (in progress, done or failed). */
  grid: LevelingGrid | undefined;
}
