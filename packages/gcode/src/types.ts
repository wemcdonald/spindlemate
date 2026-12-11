import type { MotionLimits } from "./timing.js";

/** Linear axes are mm, A is degrees. Vec4 objects are never mutated once created. */
export interface Vec4 {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly a: number;
}

export type Axis = "x" | "y" | "z" | "a";
export const AXES: readonly Axis[] = ["x", "y", "z", "a"];

/** Bitmask of axes: x=1, y=2, z=4, a=8. Used for per-axis uncertainty. */
export type AxisMask = number;
export const AXIS_BIT: Readonly<Record<Axis, number>> = { x: 1, y: 2, z: 4, a: 8 };
export const ALL_AXES: AxisMask = 15;
export const XYZ: AxisMask = 7;

export function maskAxes(mask: AxisMask): Axis[] {
  return AXES.filter((a) => (mask & AXIS_BIT[a]) !== 0);
}

export type WcsName = "G54" | "G55" | "G56" | "G57" | "G58" | "G59";
export const WCS_NAMES: readonly WcsName[] = ["G54", "G55", "G56", "G57", "G58", "G59"];

export type Units = "mm" | "inch";
export type DistanceMode = "absolute" | "relative";
export type Plane = "XY" | "ZX" | "YZ";
export type MotionMode =
  | "G0" | "G1" | "G2" | "G3"
  | "G38.2" | "G38.3" | "G38.4" | "G38.5"
  | "G81" | "G82" | "G83"
  | null;
export type SpindleState = "off" | "cw" | "ccw";

/** Full interpreter state. Coordinate convention (Smoothie/grbl): mpos = wpos + wcsOffset + g92Offset + toolOffset. */
export interface MachineState {
  /** Predicted machine position. */
  mpos: Vec4;
  wcsOffsets: Record<WcsName, Vec4>;
  activeWcs: WcsName;
  g92Offset: Vec4;
  /** Tool length offset (Smoothie folds it into the work->machine mapping). */
  toolOffset: Vec4;
  units: Units;
  distance: DistanceMode;
  plane: Plane;
  motion: MotionMode;
  /** mm/min (always mm, even in G20). 0 = never set. */
  feed: number;
  spindle: SpindleState;
  spindleSpeed: number;
  tool: number | null;
  nextTool: number | null;
  coolant: { mist: boolean; flood: boolean };
  /** Canned-cycle retract: G98 (initial Z, default) or G99 (R plane). */
  retract: "initial" | "r";
  /** Sticky canned-cycle parameters, work units already converted to mm. */
  cycle: { r: number | null; z: number | null; q: number | null; p: number | null };
  homed: boolean;
  /** G28/G30 stored positions (machine coords) and whether they are known to match the controller. */
  storedPositions: { g28: Vec4; g30: Vec4; known: { g28: boolean; g30: boolean } };
  /**
   * Per-axis uncertainty. `position`: the predicted mpos may be wrong on these axes (after a probe,
   * tool change, unknown code...). `wcs`/`g92`/`toolOffset`: the work->machine mapping may be wrong
   * (e.g. G10 L20 taken while the position was uncertain).
   */
  uncertain: { position: AxisMask; wcs: Record<WcsName, AxisMask>; g92: AxisMask; toolOffset: AxisMask };
  /** Set once any unknown G/M code has been seen: the model of the machine may be wrong from here on. */
  tainted: boolean;
  programEnded: boolean;
}

export interface InitialState {
  mpos?: Partial<Vec4>;
  wcsOffsets?: Partial<Record<WcsName, Partial<Vec4>>>;
  activeWcs?: WcsName;
  g92Offset?: Partial<Vec4>;
  toolOffset?: Partial<Vec4>;
  units?: Units;
  distance?: DistanceMode;
  plane?: Plane;
  motion?: MotionMode;
  feed?: number;
  tool?: number | null;
  spindle?: SpindleState;
  spindleSpeed?: number;
  homed?: boolean;
  /** Supplying these (e.g. from `$#`) marks them known, so G28/G30 endpoints are trusted. */
  storedPositions?: { g28?: Partial<Vec4>; g30?: Partial<Vec4> };
  uncertainPosition?: AxisMask;
}

export interface InterpreterOptions {
  /** mm/min used for G0, homing and jogs without F. Default 3000. */
  rapidRate?: number;
  /** Feed used for time estimates when F was never set. Default 1000 mm/min. */
  defaultFeed?: number;
  /** Machine position after $H / G28.2. Default the Z1's {-1,-1,-1}; A is left unchanged unless given. */
  homePosition?: { x: number; y: number; z: number; a?: number };
  /** Max chord deviation for arc approximation, mm. Default 0.01. */
  arcTolerance?: number;
  /** Hard cap on segments per arc. Default 2000. */
  maxArcSegments?: number;
  /**
   * 'smoothie' (default): G28/G30 = `G53 G0 X.. Y..` to the stored XY, axis words ignored (Smoothieware
   * grbl_mode source). 'grbl': rapid via the intermediate point, then all axes to the stored position.
   */
  g28Mode?: "smoothie" | "grbl";
  /** Z1 measures tool length after M6 (and moves to do so): mark position + Z tool offset uncertain. Default true. */
  toolChangeUncertain?: boolean;
  /**
   * Machine motion limits for run()'s time estimate (makera-z1 Z1_MOTION_LIMITS for a Z1). Default:
   * no acceleration or overheads, rapids at rapidRate.
   */
  motion?: MotionLimits;
}

export type MoveKind = "rapid" | "feed" | "arc" | "probe" | "home" | "jog";

export interface Move {
  kind: MoveKind;
  /** Machine coordinates. */
  from: Vec4;
  to: Vec4;
  /** mm/min; null for rapids/homing. */
  feed: number | null;
  /** 1-based source line (counter of step() calls, or file line in run()). */
  line: number;
  /** work = machine - offset (wcs + g92 + tool) at the time of the move. */
  offset: Vec4;
  /** The real path/endpoint may differ from the prediction. */
  uncertain?: true;
  probe?: true;
  /** Arc approximation: flat [x,y,z,a, ...] machine coords, intermediate points then `to`. */
  path?: number[];
}

export type GEvent =
  | { type: "toolChange"; line: number; tool: number | null }
  | { type: "spindle"; line: number; state: SpindleState; speed: number }
  | { type: "coolant"; line: number; mist: boolean; flood: boolean }
  | { type: "dwell"; line: number; seconds: number }
  | { type: "pause"; line: number; optional: boolean }
  | { type: "programEnd"; line: number }
  | { type: "homing"; line: number }
  | { type: "probe"; line: number; mode: string }
  | { type: "wcsSelect"; line: number; wcs: WcsName }
  | { type: "offsetChange"; line: number; command: string; wcs?: WcsName }
  | { type: "storePosition"; line: number; which: "g28" | "g30" }
  | { type: "unlock"; line: number }
  | { type: "query"; line: number; command: string }
  | { type: "shell"; line: number; command: string; args: string };

export interface Warning {
  line: number;
  message: string;
  /** Unknown/unsupported code or word: the classifier must fail closed. */
  unsupported?: true;
  /** The line could not be parsed or is semantically invalid. */
  error?: true;
}

export interface StepResult {
  line: number;
  moves: Move[];
  events: GEvent[];
  warnings: Warning[];
  /** True if any warning on this line is unsupported or an error. */
  unsupported: boolean;
  error: string | undefined;
  /** Snapshot after the line. */
  state: MachineState;
}

export interface Bounds {
  min: Vec4;
  max: Vec4;
}
