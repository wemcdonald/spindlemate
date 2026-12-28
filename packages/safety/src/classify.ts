import {
  AXIS_BIT,
  Interpreter,
  WCS_NAMES,
  XYZ,
  parseLine,
  type AxisMask,
  type InitialState,
  type MachineState,
  type Move,
  type ParsedLine,
  type StepResult,
  type Vec4,
  type WcsName,
} from "@spindlemate/gcode";
import {
  isReadOnlyCommand,
  parseLevelingCommand,
  zRebasedText,
  TRUST_DEFAULTS,
  type ClassifiedPlan,
  type ConfirmCategory,
  type KnownSurface,
  type RiskCategory,
  type RotarySnapshot,
  type SafetyConfig,
  type SafetySnapshot,
  type StepInput,
  type StepVerdict,
  type Vec3,
  type Verdict,
} from "@spindlemate/protocol";

/**
 * How it works
 * ------------
 * Two interpreters run side by side. The primary is seeded with everything the snapshot tells us.
 * The shadow is seeded identically, except every value we do NOT know (machine position when
 * disconnected, missing WCS offsets, a bad tool offset, and after a job or raw command: all offsets,
 * units, distance mode and plane) is replaced by an arbitrary different value. Any predicted
 * coordinate that differs between the two depends on an unknown, so it is treated as uncertain.
 * This is combined with the interpreter's own per-axis uncertainty (after probes, tool changes,
 * unknown codes...). Uncertain moves are never auto, except a Z-only move to a known machine Z at or
 * above clearance (it can only go up, or stay above clearance).
 *
 * Probe bounds
 * ------------
 * A probe (G38.2-.5) stops somewhere on the straight segment from its start to its target (at
 * contact, or at the target; the Z1 does no automatic pull-off). When a probe starts from a fully
 * known position with a known target and no bound is already active, the stop point is "bounded"
 * instead of unknown: the primary and shadow worlds take the target end (their probe-moved axes are
 * marked known again), and a third interpreter `q` is started at the other end (the probe's start).
 * Every later operation the interpreter models (G0/G1 relative or absolute, G53, G10 L20, G92,
 * G28.1...) is affine in the start position, so any quantity on the real machine lies between its
 * value in the primary and in `q`, and every check we make on a straight move (endpoint inside
 * travel, Z going down, minimum Z of an XY move vs clearance) has its worst case at one of the two
 * ends. So a straight move whose positions differ between the primary and `q` is checked at both
 * ends and gets the worse findings. This avoids per-axis interval plumbing through the interpreter.
 * Fail closed: arcs, or a line where the two interpreters emit different moves, are reported as
 * uncertain like today and the bound collapses (everything that differs becomes uncertain in the
 * primary). Only one bound at a time: a second probe while one is active is unknown as before.
 * Predicted end positions stay undefined while `q` disagrees (the executor's deviation check).
 *
 * Known surfaces and the A axis
 * -----------------------------
 * The snapshot can carry tops that recent probe touches measured, and what turns with A. A move
 * that would ask only because it goes down (or moves XY below clearance) runs without asking when
 * its whole straight path stays within `surfaceRadius` of a touch point (XY) and at least
 * `surfaceClearance` above the highest such top. A Z-down probe from above a known top runs without
 * asking when its travel ends at most `probeOvertravel` past it. An A move runs without asking when
 * the tip stays above everything that turns. All of this needs a fully known position, the same
 * tool and TLO as the touch, and the spindle off; nothing that blocks is ever relaxed. Once a plan
 * changes or measures the tool, homes, unlocks, runs a job or a raw command, the rest of the plan
 * uses neither (the executor re-checks each step against the live snapshot anyway).
 */

const RANK: Record<Verdict, number> = { auto: 0, confirm: 1, blocked: 2 };
const EPS = 1e-6;
const X = AXIS_BIT.x, Y = AXIS_BIT.y, Z = AXIS_BIT.z;

const CONFIRMABLE = new Set<RiskCategory>([
  "z_down", "xy_below_clearance", "probe", "spindle", "laser", "offset_write",
  "job_start", "homing", "tool_change", "raw", "unknown",
] satisfies ConfirmCategory[]);

interface Finding {
  verdict: Verdict;
  category: RiskCategory | undefined;
  reason: string;
  /** Fragment for the confirm question. Defaults to `reason`; "" leaves it out. */
  prompt?: string;
}

interface World {
  p: Interpreter;
  s: Interpreter;
  /** Snapshot had no machine position: every motion asks (no uncertain-position exception) until homing. */
  noPosException: boolean;
  /** An internal error happened in an earlier step: nothing after it can be trusted. */
  broken: string | undefined;
  /** The snapshot named a valid active WCS (else G10 L20 Pn≠0 cannot be shown to target it). */
  activeKnown: boolean;
  /** Active tool number as the machine sees it (tracked through M6 / M493.2 in the plan). */
  tool: number | undefined;
  /** Laser mode (status L:, then M321 / M322 in the plan); undefined = unknown. */
  laserMode: boolean | undefined;
  /** Work origins whose Z zero predates a tool-setter reference move: origin -> mm (snapshot zRebased). */
  zRebased: Map<string, number>;
  /** Origins already warned about in this plan. */
  zRebasedWarned: Set<string>;
  fileWcs: Record<string, string[]> | undefined;
  /** Probe registration (undefined = unknown: probing blocked). */
  probe: { registered: boolean; alive: boolean | undefined } | undefined;
  /** Tool length offset from the snapshot, if known (to predict the G10 L2 readout jump). */
  tlo: number | undefined;
  /**
   * Active probe bound: the primary world as if the last probe had stopped at its start instead of
   * its target (see "Probe bounds" above). Undefined when no bound is active.
   */
  q: Interpreter | undefined;
  /** Surfaces from the snapshot (checked for age, tool and TLO where they are used). */
  surfaces: KnownSurface[];
  rotary: RotarySnapshot | undefined;
  /** Snapshot time (ms since epoch), for surface age. */
  time: number;
  /**
   * The plan did something after which surfaces and the rotary geometry no longer apply (tool
   * change or measure, homing, unlock, job, raw command, lost track).
   */
  knownOff: boolean;
  /**
   * Auto-leveling: "stale" = compensation from a grid probed before the plan is on; "fresh" = this
   * plan probed one; "queued" = a `buffer M495 … A B I J H` waits for the next `play`, which levels
   * first; "off" = none.
   */
  leveling: "stale" | "fresh" | "queued" | "off";
  /** Range of the grid that was on when the plan was checked (for the reason text). */
  levelingDelta: number | undefined;
  /** SD files that lower Z before moving over the work (snapshot fileEntries). */
  fileEntries: Record<string, string> | undefined;
}

// Arbitrary perturbations for the shadow world.
const PM: Vec4 = { x: 123.457, y: -78.913, z: 45.671, a: 0 };
const PW: Vec4 = { x: -211.37, y: 139.71, z: -63.19, a: 0 };
const PG: Vec4 = { x: 31.9, y: -47.3, z: 17.7, a: 0 };
const PT_Z = 29.13;

const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
function isVec3(v: unknown): v is Vec3 {
  if (typeof v !== "object" || v === null) return false;
  const o = v as Record<string, unknown>;
  return finite(o.x) && finite(o.y) && finite(o.z);
}
const isWcs = (w: unknown): w is WcsName => typeof w === "string" && (WCS_NAMES as readonly string[]).includes(w);
const add = (a: Vec4, b: Vec4): Vec4 => ({ x: a.x + b.x, y: a.y + b.y, z: a.z + b.z, a: a.a + b.a });

function diffMask(a: Vec4, b: Vec4): AxisMask {
  let m = 0;
  if (Math.abs(a.x - b.x) > EPS) m |= X;
  if (Math.abs(a.y - b.y) > EPS) m |= Y;
  if (Math.abs(a.z - b.z) > EPS) m |= Z;
  return m;
}
/** diffMask including A. */
function diffMask4(a: Vec4, b: Vec4): AxisMask {
  return diffMask(a, b) | (Math.abs(a.a - b.a) > EPS ? AXIS_BIT.a : 0);
}

// ------------------------------------------------------------------ formatting

/** Machine position: always at least one decimal ("-1.0", "-21.25"). */
export function fmtPos(v: number): string {
  const r = Math.round(v * 1000) / 1000;
  return Number.isInteger(r) ? r.toFixed(1) : String(r);
}
/** Distance: trimmed ("20", "2.5"). */
export function fmtDist(v: number): string {
  return String(Math.round(Math.abs(v) * 1000) / 1000);
}
const code = (t: string): string => "`" + (t.length > 80 ? t.slice(0, 77) + "..." : t) + "`";

/*
 * Wording rules for reasons and prompts (Will reads these at the machine):
 *  - say the direction in words, with the axis sign after it: the Z1 seen from the front has +X to
 *    the right, +Y toward the back (away from you), +Z up;
 *  - name the frame of every coordinate: "machine Z -3.0", "work Z 5.0 (G54)";
 *  - an offset change says it moves the work origin and that the head does not move;
 *  - lead with what happens, numbers after.
 */
const DIR_WORDS = { x: ["left", "right"], y: ["toward the front", "toward the back"], z: ["down", "up"] } as const;

/** "right (+X)", "toward the front (-Y)", "down (-Z)". */
function dirWord(ax: "x" | "y" | "z", d: number): string {
  return `${DIR_WORDS[ax][d < 0 ? 0 : 1]} (${d < 0 ? "-" : "+"}${ax.toUpperCase()})`;
}

/** "6 mm right (+X) and 2 mm toward the back (+Y)"; "" when there is no XY motion. */
function xyMoveText(dx: number, dy: number): string {
  const parts: string[] = [];
  if (Math.abs(dx) > EPS) parts.push(`${fmtDist(dx)} mm ${dirWord("x", dx)}`);
  if (Math.abs(dy) > EPS) parts.push(`${fmtDist(dy)} mm ${dirWord("y", dy)}`);
  return parts.join(" and ");
}

/** "X, Y and Z" for an axis mask. */
function axesList(mask: AxisMask): string {
  const a = (["x", "y", "z"] as const).filter((ax) => mask & AXIS_BIT[ax]).map((ax) => ax.toUpperCase());
  return a.length <= 1 ? (a[0] ?? "") : `${a.slice(0, -1).join(", ")} and ${a[a.length - 1]!}`;
}

/** The work frame a move runs in, when its offset is known (else work coordinates are not shown). */
interface Frame {
  wcs: WcsName;
  offset: Vec4;
}

/** " (work Z 5.0, G54)" for a machine value, or "" without a known frame. */
function workNote(frame: Frame | undefined, axes: readonly ("x" | "y" | "z")[], p: Vec4): string {
  if (frame === undefined) return "";
  return ` (work ${axes.map((a) => `${a.toUpperCase()} ${fmtPos(p[a] - frame.offset[a])}`).join(" ")}, ${frame.wcs})`;
}

const wcsLabel = (w: WcsName): string => {
  const n = (WCS_NAMES as readonly string[]).indexOf(w);
  return n >= 0 ? `work origin ${n + 1} (${w})` : w;
};

// ------------------------------------------------------------------ world setup

function makeWorld(snapshot: SafetySnapshot): World {
  const snap: Partial<SafetySnapshot> = typeof snapshot === "object" && snapshot !== null ? snapshot : {};
  const mposOk = isVec3(snap.mpos);
  const mpos = mposOk ? { x: snap.mpos!.x, y: snap.mpos!.y, z: snap.mpos!.z, a: 0 } : { x: 0, y: 0, z: 0, a: 0 };
  const activeOk = isWcs(snap.activeWcs);
  const activeWcs: WcsName = activeOk ? (snap.activeWcs as WcsName) : "G54";
  const offsets: unknown = snap.wcsOffsets;
  const pW: Partial<Record<WcsName, Partial<Vec4>>> = {};
  const sW: Partial<Record<WcsName, Partial<Vec4>>> = {};
  for (const w of WCS_NAMES) {
    const o = typeof offsets === "object" && offsets !== null ? (offsets as Record<string, unknown>)[w] : undefined;
    const known = isVec3(o) && !(w === activeWcs && !activeOk);
    if (known) {
      pW[w] = { x: o.x, y: o.y, z: o.z, a: 0 };
      sW[w] = pW[w];
    } else {
      pW[w] = { x: 0, y: 0, z: 0, a: 0 };
      sW[w] = PW;
    }
  }
  const tloOk = finite(snap.toolOffsetZ);
  const homed = snap.homed === true;
  // The temporary shift (G92), e.g. laser mode's Z offset: known when `$#` reported it.
  const g92 = isVec3(snap.g92Offset) ? { x: snap.g92Offset.x, y: snap.g92Offset.y, z: snap.g92Offset.z, a: 0 } : undefined;
  const base: InitialState = { activeWcs, homed, ...(g92 ? { g92Offset: g92 } : {}) };
  const p = new Interpreter({
    ...base,
    mpos,
    wcsOffsets: pW,
    toolOffset: { z: tloOk ? snap.toolOffsetZ! : 0 },
    uncertainPosition: mposOk ? 0 : XYZ,
  });
  const s = new Interpreter({
    ...base,
    mpos: mposOk ? mpos : PM,
    wcsOffsets: sW,
    toolOffset: { z: tloOk ? snap.toolOffsetZ! : PT_Z },
    uncertainPosition: mposOk ? 0 : XYZ,
  });
  const probeIn: unknown = snap.probe;
  let probe: World["probe"];
  if (typeof probeIn === "object" && probeIn !== null && typeof (probeIn as { registered?: unknown }).registered === "boolean") {
    const pr = probeIn as { registered: boolean; alive?: unknown };
    probe = { registered: pr.registered, alive: typeof pr.alive === "boolean" ? pr.alive : undefined };
  }
  // An alarm since a touch also clears the server's list; this covers a snapshot taken during one.
  const surfaces = snap.state === "Alarm" ? [] : readSurfaces(snap.surfaces);
  const rot: unknown = snap.rotary;
  let rotary: RotarySnapshot | undefined;
  if (typeof rot === "object" && rot !== null) {
    const r = rot as Partial<Record<keyof RotarySnapshot, unknown>>;
    if (finite(r.axisZ) && finite(r.stockRadius) && r.stockRadius > 0) {
      rotary = { axisZ: r.axisZ, stockRadius: r.stockRadius, from: typeof r.from === "string" ? r.from : "setup" };
    }
  }
  return {
    p,
    s,
    noPosException: !mposOk,
    broken: undefined,
    activeKnown: activeOk,
    tool: finite(snap.tool) ? snap.tool : undefined,
    laserMode: typeof snap.laserMode === "boolean" ? snap.laserMode : undefined,
    zRebased: new Map(Object.entries(typeof snap.zRebased === "object" && snap.zRebased !== null ? snap.zRebased : {}).filter((e): e is [string, number] => finite(e[1]))),
    zRebasedWarned: new Set(),
    fileWcs: snap.fileWcs && typeof snap.fileWcs === "object" ? snap.fileWcs : undefined,
    probe,
    tlo: tloOk ? snap.toolOffsetZ : undefined,
    q: undefined,
    surfaces,
    rotary,
    time: finite(snap.time) ? snap.time : Date.now(),
    knownOff: false,
    leveling: snap.leveling && finite(snap.leveling.maxDelta) ? "stale" : "off",
    levelingDelta: snap.leveling && finite(snap.leveling.maxDelta) ? snap.leveling.maxDelta : undefined,
    fileEntries: snap.fileEntries && typeof snap.fileEntries === "object" ? snap.fileEntries : undefined,
  };
}

const NORMALS = new Set<unknown>(["+z", "+x", "-x", "+y", "-y"]);

function readSurfaces(v: unknown): KnownSurface[] {
  if (!Array.isArray(v)) return [];
  const out: KnownSurface[] = [];
  for (const e of v) {
    if (typeof e !== "object" || e === null) continue;
    const o = e as Partial<Record<keyof KnownSurface, unknown>>;
    if (!isVec3(o.point) || !NORMALS.has(o.normal) || !finite(o.tool) || !finite(o.tlo) || !finite(o.at)) continue;
    out.push({ point: { x: o.point.x, y: o.point.y, z: o.point.z }, normal: o.normal as KnownSurface["normal"], tool: o.tool, tlo: o.tlo, at: o.at });
  }
  return out;
}

// ------------------------------------------------------------------ probe bounds

/**
 * Start a probe bound after a probe line (see "Probe bounds" above): `q` copies the primary but sits
 * at the probe's start on the probed axes, and the primary/shadow stop treating those axes as
 * unknown. The interpreter has no API to clear position uncertainty, so this writes the mask in its
 * live state (the only place the classifier mutates interpreter state).
 */
function startBound(w: World, from: Vec4, moved: AxisMask): void {
  const st = w.p.state;
  const pick = (ax: "x" | "y" | "z"): number => (moved & AXIS_BIT[ax] ? from[ax] : st.mpos[ax]);
  const mpos: Vec4 = { x: pick("x"), y: pick("y"), z: pick("z"), a: st.mpos.a };
  w.q = new Interpreter({
    activeWcs: st.activeWcs,
    motion: st.motion,
    feed: st.feed,
    tool: st.tool,
    spindle: st.spindle,
    spindleSpeed: st.spindleSpeed,
    homed: st.homed,
    mpos,
    wcsOffsets: { ...st.wcsOffsets },
    g92Offset: st.g92Offset,
    toolOffset: st.toolOffset,
    units: st.units,
    distance: st.distance,
    plane: st.plane,
    storedPositions: { g28: st.storedPositions.g28, g30: st.storedPositions.g30 },
    uncertainPosition: st.uncertain.position & ~moved,
  });
  w.p.state.uncertain.position &= ~moved;
  w.s.state.uncertain.position &= ~moved;
}

/** End the bound, failing closed: everything that differs between the primary and `q` becomes uncertain. */
function collapseBound(w: World): void {
  const q = w.q;
  if (q === undefined) return;
  const a = w.p.state, b = q.state;
  a.uncertain.position |= diffMask4(a.mpos, b.mpos);
  for (const n of WCS_NAMES) a.uncertain.wcs[n] |= diffMask4(a.wcsOffsets[n], b.wcsOffsets[n]);
  a.uncertain.g92 |= diffMask4(a.g92Offset, b.g92Offset);
  a.uncertain.toolOffset |= diffMask4(a.toolOffset, b.toolOffset);
  if (diffMask4(a.storedPositions.g28, b.storedPositions.g28) !== 0) a.storedPositions.known.g28 = false;
  if (diffMask4(a.storedPositions.g30, b.storedPositions.g30) !== 0) a.storedPositions.known.g30 = false;
  w.q = undefined;
}

/** The bound no longer matters once nothing depends on where the probe stopped. */
function boundResolved(a: Readonly<MachineState>, b: Readonly<MachineState>): boolean {
  if (diffMask4(a.mpos, b.mpos) || diffMask4(a.g92Offset, b.g92Offset) || diffMask4(a.toolOffset, b.toolOffset)) return false;
  if (diffMask4(a.storedPositions.g28, b.storedPositions.g28) || diffMask4(a.storedPositions.g30, b.storedPositions.g30)) return false;
  return WCS_NAMES.every((n) => diffMask4(a.wcsOffsets[n], b.wcsOffsets[n]) === 0);
}

const BOUND_NOTE = " (for anywhere the earlier probe could have stopped)";

/**
 * After something we cannot model (a job, a raw console command, unparseable input, an unknown code)
 * the machine's position, offsets and modal state are all unknown. Rebuild both worlds so the shadow
 * differs in every unknown.
 */
function loseTrack(w: World): void {
  const st = w.p.state;
  const common: InitialState = {
    activeWcs: st.activeWcs,
    motion: st.motion,
    feed: st.feed,
    tool: st.tool,
    spindle: st.spindle,
    spindleSpeed: st.spindleSpeed,
    homed: st.homed,
    uncertainPosition: XYZ,
  };
  w.p = new Interpreter({
    ...common,
    mpos: st.mpos,
    wcsOffsets: { ...st.wcsOffsets },
    g92Offset: st.g92Offset,
    toolOffset: st.toolOffset,
    units: st.units,
    distance: st.distance,
    plane: st.plane,
  });
  const sW: Partial<Record<WcsName, Partial<Vec4>>> = {};
  for (const n of WCS_NAMES) sW[n] = add(st.wcsOffsets[n], PW);
  w.s = new Interpreter({
    ...common,
    mpos: add(st.mpos, PM),
    wcsOffsets: sW,
    g92Offset: add(st.g92Offset, PG),
    toolOffset: { ...st.toolOffset, z: st.toolOffset.z + PT_Z },
    units: st.units === "mm" ? "inch" : "mm",
    distance: st.distance === "absolute" ? "relative" : "absolute",
    plane: st.plane === "XY" ? "ZX" : "XY",
  });
  // Everything is uncertain now; a probe bound has nothing left to add.
  w.q = undefined;
  w.knownOff = true;
}

// ------------------------------------------------------------------ line analysis

const GM_RE = /([GM])\s*0*(\d+(?:\.\d+)?)/g;

function gmCodes(parsed: ParsedLine, t: string): Set<string> {
  const out = new Set<string>();
  if (parsed.kind === "gcode") {
    for (const w of parsed.words) if (w.letter === "G" || w.letter === "M") out.add(w.letter + Math.round(w.value * 10));
  } else if (parsed.kind === "error") {
    // Unparseable: scan textually so a denylisted code inside garbage is still caught (fail closed).
    for (const m of t.toUpperCase().matchAll(GM_RE)) out.add(m[1]! + Math.round(Number(m[2]) * 10));
  }
  return out;
}

/**
 * Always blocked, whatever the configured denylist says (a user-edited list can't drop these):
 * EEPROM erase, firmware update, factory config reset.
 */
const HARD_DENY = ["M498.2", "dfu", "upgrade", "config-default", "config-restore", "format"];

function denylistHit(t: string, parsed: ParsedLine, cfg: SafetyConfig): string | undefined {
  const configured: unknown = cfg.denylist;
  const list = [...HARD_DENY, ...(Array.isArray(configured) ? configured : [])];
  const first = (t.split(/\s+/)[0] ?? "").toLowerCase();
  let codes: Set<string> | undefined;
  for (const e of list) {
    if (typeof e !== "string") continue;
    const el = e.trim().toLowerCase();
    if (el === "") continue;
    const m = /^([gm])\s*0*(\d+(?:\.\d+)?)$/.exec(el);
    if (m) {
      codes ??= gmCodes(parsed, t);
      if (codes.has(m[1]!.toUpperCase() + Math.round(Number(m[2]) * 10))) return e;
    } else if (first.startsWith(el)) return e;
  }
  return undefined;
}

const OFFSET_CODES = new Set(["G100", "G920", "G921", "G922", "G923", "G281", "G301"]);

interface LineCtx {
  w: World;
  cfg: SafetyConfig;
  out: Finding[];
  /** The step's own words (description, prompt, expect), lowercased, to check a probe's direction against. */
  text: string;
}

/** Machine coordinate of a work origin's zero on one axis (work = machine - WCS - G92 - tool length). */
const zeroAt = (st: MachineState, wcs: WcsName, ax: "x" | "y" | "z"): number => st.wcsOffsets[wcs][ax] + st.g92Offset[ax] + st.toolOffset[ax];

/** "2 mm higher", "3.5 mm left": how far a work origin's zero moved on one axis. */
function shiftWord(ax: "x" | "y" | "z", d: number): string {
  const word = ax === "z" ? (d < 0 ? "lower" : "higher") : DIR_WORDS[ax][d < 0 ? 0 : 1];
  return `${fmtDist(d)} mm ${word}`;
}

/**
 * What an offset write does, in words: which work origin, where its zero moves (machine coordinates,
 * when every world agrees), and that the head stays put. `befores`/`afters`: primary, shadow and
 * probe-bound states (the bound one undefined when no bound is active).
 */
function offsetText(
  t: string,
  parsed: ParsedLine,
  codes: Set<string>,
  r: StepResult,
  befores: [MachineState, MachineState, MachineState | undefined],
  afters: [MachineState, MachineState, MachineState | undefined],
): string {
  const still = "; the head doesn't move";
  if (codes.has("G281") || codes.has("G301")) {
    return `Stores the current position as the ${codes.has("G281") ? "G28" : "G30"} return point (${code(t)})${still}`;
  }
  const ev = r.events.find((e) => e.type === "offsetChange");
  const after = afters[0];
  const wcs: WcsName = ev?.type === "offsetChange" && ev.wcs !== undefined ? ev.wcs : after.activeWcs;
  const label = wcsLabel(wcs);
  const vals = (["x", "y", "z"] as const).flatMap((ax) => {
    const v = parsed.kind === "gcode" ? parsed.words.find((wd) => wd.letter === ax.toUpperCase())?.value : undefined;
    return v === undefined ? [] : [`${ax.toUpperCase()} ${fmtNum(v)}`];
  });
  let head: string;
  if (codes.has("G921") || codes.has("G922")) head = `Clears the G92 shift, so work coordinates go back to ${label} as stored`;
  else if (codes.has("G923")) head = `Restores the saved G92 shift on ${label}`;
  else if (codes.has("G920")) head = `Shifts ${label} with G92 (temporary) so the current position reads ${vals.length > 0 ? vals.join(" ") : "as given"}`;
  else if (ev?.type === "offsetChange" && ev.command === "G10 L20") head = `Sets ${label} so the current position reads ${vals.length > 0 ? vals.join(" ") : "as given"}`;
  else head = `Sets ${label} to ${vals.length > 0 ? vals.join(" ") : "new values"} (${code(t)})`;
  // Where each axis's zero moves. Known only where the primary, shadow and bound worlds agree.
  const moves: string[] = [];
  for (const ax of ["x", "y", "z"] as const) {
    const bit = AXIS_BIT[ax];
    const old = befores.filter((st): st is MachineState => st !== undefined).map((st) => zeroAt(st, wcs, ax));
    const now = afters.filter((st): st is MachineState => st !== undefined).map((st) => zeroAt(st, wcs, ax));
    if (Math.abs(now[0]! - old[0]!) <= EPS && now.every((v) => Math.abs(v - now[0]!) <= EPS) && old.every((v) => Math.abs(v - old[0]!) <= EPS)) continue;
    const A = ax.toUpperCase();
    const oldKnown = old.every((v) => Math.abs(v - old[0]!) <= EPS);
    const unc = (after.uncertain.wcs[wcs] | after.uncertain.g92 | after.uncertain.toolOffset) & bit;
    const pAndS = Math.abs(now[0]! - now[1]!) <= EPS;
    const nowKnown = unc === 0 && now.every((v) => Math.abs(v - now[0]!) <= EPS);
    if (nowKnown && oldKnown) moves.push(`${A}0 moves ${shiftWord(ax, now[0]! - old[0]!)}, from machine ${A} ${fmtPos(old[0]!)} to ${fmtPos(now[0]!)}`);
    else if (nowKnown) moves.push(`${A}0 moves to machine ${A} ${fmtPos(now[0]!)}`);
    else if (pAndS && afters[2] !== undefined && unc === 0) moves.push(`${A}0 moves to where the probe touched`);
    else moves.push(`${A}0 moves by an amount the checker can't tell (the position isn't known here)`);
  }
  return `${head}${moves.length > 0 ? ` (${moves.join("; ")})` : " (no change)"}${still}`;
}

function runLine(ctx: LineCtx, line: string): void {
  const { w, cfg, out } = ctx;
  const n0 = out.length;
  const t = line.trim();
  if (t === "") return;
  if (t === "?") {
    out.push({ verdict: "auto", category: "read", reason: "Reads the machine status (?)" });
    return;
  }
  const parsed = parseLine(t);
  const deny = denylistHit(t, parsed, cfg);
  if (deny !== undefined) {
    out.push({ verdict: "blocked", category: "denylisted", reason: `${code(t)} is on the denylist (${deny}) and is never sent` });
  }

  if (parsed.kind === "gcode" && isReadOnlyCommand(t)) {
    out.push({ verdict: "auto", category: "read", reason: `Read-only command ${code(t)}` });
    return;
  }

  // Z1 firmware quirks around offsets and tool changes (checked before interpreting the line).
  firmwareQuirks(ctx, t, parsed);

  if (parsed.kind === "shell") {
    if (parsed.command === "play") {
      out.push({
        verdict: "confirm",
        category: "job_start",
        reason: `Starts the job ${parsed.args === "" ? "(no file given)" : parsed.args}${w.leveling === "queued" ? ", after the queued auto-leveling" : ""}`,
      });
      if (w.leveling === "stale") {
        out.push({
          verdict: "confirm",
          category: "job_start",
          reason:
            `Auto-leveling from an earlier grid is still on${w.levelingDelta !== undefined ? ` (its range ${fmtNum(w.levelingDelta)} mm)` : ""}: ` +
            "this file runs with that grid's Z correction. On new stock or another area, clear it first (M370) or level again",
        });
      }
      for (const o of w.fileWcs?.[parsed.args.trim()] ?? [w.p.state.activeWcs]) zRebasedFinding(ctx, o, "job_start");
      const entry = w.fileEntries?.[parsed.args.trim()];
      if (entry) {
        out.push({
          verdict: "confirm",
          category: "job_start",
          reason: `${entry}. Move it there first (G53 G0 Z-1, then over the work), or fix the file to move X Y before Z`,
        });
      }
      if (w.leveling === "queued") w.leveling = "fresh";
      loseTrack(w);
    } else if (parsed.command === "buffer") {
      bufferLine(ctx, parsed.args);
    } else if (isReadOnlyCommand(t)) {
      out.push({ verdict: "auto", category: "read", reason: `Read-only command ${code(t)}` });
    } else {
      out.push({ verdict: "confirm", category: "raw", reason: `Runs console command ${code(t)}` });
      loseTrack(w);
    }
    // Keep the interpreters' line counters in step; they ignore shell lines.
    return;
  }

  // Z1-specific M codes the interpreter does not know. Accessory on/off codes are taken off the line
  // before interpreting (they cannot move anything); the rest stay, so the interpreter still treats
  // them as unknown (position and offsets uncertain afterwards), but they get a specific category.
  const z1: Z1Code[] = [];
  let interpLine = t;
  if (parsed.kind === "gcode") {
    const kept = [];
    const level = parseLevelingCommand(t);
    for (const wd of parsed.words) {
      const c = Math.round(wd.value * 10);
      const zc = wd.letter === "M" ? (c === 4950 && level ? levelingCode(level) : z1MCode(c)) : wd.letter === "G" ? z1GCode(c) : undefined;
      if (zc) z1.push(zc);
      if (!(zc && (zc.kind === "accessory" || zc.kind === "state"))) kept.push(wd);
    }
    // M331.1's S is the fan speed, not a spindle speed.
    const fanS = z1.some((z) => z.name === "M331.1");
    if (z1.some((z) => z.kind === "accessory" || z.kind === "state")) interpLine = kept.filter((wd) => !(fanS && wd.letter === "S")).map((wd) => wd.letter + numStr(wd.value)).join(" ");
    // A macro's letters are its parameters (M495 X Y A B…, G32 R X Y A B…), not a move: the
    // interpreter sees the code alone (unsupported, so position is uncertain afterwards).
    const macros = z1.filter((z) => z.motion === true);
    if (macros.length > 0) interpLine = macros.map((z) => z.name).join(" ");
  }

  const before: MachineState = w.p.snapshot();
  const sBefore: MachineState = w.s.snapshot();
  const qBefore: MachineState | undefined = w.q?.snapshot();
  const r: StepResult = w.p.step(interpLine);
  const rs: StepResult = w.s.step(interpLine);
  const rq: StepResult | undefined = w.q?.step(interpLine);
  const codes = gmCodes(parsed, t);

  for (const z of z1) {
    if (z.laserMode !== undefined) w.laserMode = z.laserMode;
    if (z.name === "M321") w.tool = LASER_TOOL; // the firmware runs M6 T8888
  }

  // ----- events
  for (const ev of r.events) {
    switch (ev.type) {
      case "query":
        out.push({ verdict: "auto", category: "read", reason: `Reads ${ev.command}` });
        break;
      case "unlock":
        out.push({ verdict: "confirm", category: "raw", reason: "Clears the alarm lock ($X)" });
        break;
      case "homing":
        out.push({
          verdict: "confirm",
          category: "homing",
          reason: `Homes the machine (${parsed.kind === "dollar" ? "$H" : "G28.2"}): the head rises to the top, then X and Y move to home`,
        });
        break;
      case "spindle":
        if (w.laserMode === true || (w.laserMode === undefined && w.tool === LASER_TOOL)) {
          // In laser mode M3/M4 fire the laser and S is its power (0-1), not an rpm.
          const maybe = w.laserMode === true ? "" : " if laser mode is on (otherwise it starts the spindle)";
          if (ev.state === "off") out.push({ verdict: "auto", category: undefined, reason: w.laserMode === true ? "Turns the laser off" : "Turns the laser or spindle off" });
          else
            out.push({
              verdict: "confirm",
              category: w.laserMode === true ? "laser" : "spindle",
              reason: ev.speed > 0 ? `Fires the laser at ${laserPower(ev.speed)} power (S${numStr(ev.speed)})${maybe}` : `Fires the laser (no power set)${maybe}`,
            });
        } else if (ev.state === "off") out.push({ verdict: "auto", category: undefined, reason: "Turns the spindle off" });
        else {
          const dir = ev.state === "ccw" ? " counter-clockwise" : "";
          out.push({
            verdict: "confirm",
            category: "spindle",
            reason: ev.speed > 0 ? `Starts the spindle${dir} at ${fmtDist(ev.speed)} rpm` : `Starts the spindle${dir} (no speed set)`,
          });
        }
        break;
      case "toolChange":
        out.push({
          verdict: "confirm",
          category: "tool_change",
          reason: `Changes the tool${ev.tool === null ? "" : ` to T${ev.tool}`} (M6), then the Z1 measures its length`,
        });
        break;
      default:
        break;
    }
  }
  // Lowering Z in a work origin whose Z zero no longer matches the tools measured since.
  if (!codes.has("G530") && r.moves.some((m) => m.to.z < m.from.z - EPS)) zRebasedFinding(ctx, r.state.activeWcs, "z_down");
  if ([...codes].some((c) => OFFSET_CODES.has(c))) {
    out.push({ verdict: "confirm", category: "offset_write", reason: offsetText(t, parsed, codes, r, [before, sBefore, qBefore], [r.state, rs.state, rq?.state]) });
  }
  for (const z of z1) {
    if (z.kind === "accessory" || z.kind === "state") {
      out.push({ verdict: "auto", category: undefined, reason: z.text });
      if (z.leveling !== undefined) w.leveling = z.leveling === "on" ? "fresh" : "off";
      continue;
    }
    if (z.motion === true && !before.homed) {
      out.push({
        verdict: "blocked",
        category: "unhomed_motion",
        reason: `The machine is not homed, so ${code(t)} would move it without known limits. Home first ($H)`,
      });
    }
    if (z.kind === "probe") probeGate(ctx, z.changesToProbe === true);
    out.push({ verdict: "confirm", category: z.kind, reason: z.text });
    if (z.setsZero === true) out.push({ verdict: "confirm", category: "offset_write", reason: "Also moves the active work origin's Z0 to the surface height the grid finds at its first point (M495 O)" });
    if (z.leveling !== undefined) w.leveling = z.leveling === "on" ? "fresh" : "off";
    if (z.changesToProbe === true && w.tool !== 0 && w.tool !== 9999) {
      // M495 swaps a cutter for the probe (manual change, measure, M493.2 T0) before it probes.
      w.tool = 0;
      w.probe = { registered: true, alive: w.probe?.alive };
    }
  }
  const handled = new Set(z1.map((z) => `unsupported ${z.name.startsWith("G") ? "G" : "M"}-code ${z.name}`));

  // ----- warnings: anything the interpreter cannot model fails closed
  const msgs = r.warnings.filter((wn) => !handled.has(wn.message)).map((wn) => wn.message);
  if (msgs.length > 0) {
    out.push({
      verdict: "confirm",
      category: "unknown",
      reason: `${code(t)} cannot be fully checked: ${msgs.join("; ")}`,
      prompt: `Send ${code(t)}, which the safety checker cannot fully model (${msgs.join("; ")})`,
    });
  }

  // ----- moves (a tool change, measure, homing or unlock on this line already voids surfaces for them)
  if (out.slice(n0).some((f) => f.category !== undefined && FORGETS.has(f.category))) w.knownOff = true;
  const mr = analyzeMoves(ctx, t, before, r, rs, rq);

  // ----- anything that may have changed state we cannot model
  const lost =
    parsed.kind === "error" ||
    (parsed.kind === "dollar" && r.warnings.some((wn) => wn.unsupported === true)) ||
    (!before.tainted && r.state.tainted);
  if (lost) loseTrack(w);
  else {
    if (mr.collapse) collapseBound(w);
    else if (w.q !== undefined && boundResolved(w.p.state, w.q.state)) w.q = undefined;
    if (mr.bound !== undefined && w.q === undefined && msgs.length === 0) startBound(w, mr.bound.from, mr.bound.moved);
  }

  // Track the active tool / probe registration through the plan (M6 Tn, M493.2 Tn).
  const newTool = toolAfter(parsed, r);
  if (newTool !== undefined) {
    const changed = newTool !== w.tool;
    w.tool = newTool;
    if (changed || w.probe === undefined) w.probe = { registered: newTool === 0 || newTool === 9999, alive: undefined };
  }
}

/** Tool number the machine will report after this line (M6 Tn on the line, or M493.2 Tn). */
function toolAfter(parsed: ParsedLine, r: StepResult): number | undefined {
  if (parsed.kind !== "gcode") return undefined;
  const t = parsed.words.find((wd) => wd.letter === "T");
  if (t === undefined || !Number.isInteger(t.value)) return undefined;
  const ms = parsed.words.filter((wd) => wd.letter === "M").map((wd) => Math.round(wd.value * 10));
  if (ms.includes(4932)) return t.value;
  if (ms.includes(60) && r.events.some((e) => e.type === "toolChange")) return t.value;
  return undefined;
}

/** Firmware WCS order: P1..P9 = G54..G59, G59.1..G59.3 (Robot.cpp:568-640, MAX_WCS = 9). */
const FW_WCS = ["G54", "G55", "G56", "G57", "G58", "G59", "G59.1", "G59.2", "G59.3"] as const;

function wordVal(parsed: ParsedLine, letter: string): number | undefined {
  return parsed.kind === "gcode" ? parsed.words.find((wd) => wd.letter === letter)?.value : undefined;
}

/**
 * Z1 firmware behaviour we refuse or flag (research/tool-state.md):
 *  - `G10 L2` stores the offset as typed, but any G10 with a Z word also clears the tool length
 *    offset and re-bases REFMZ to the current tool (Robot.cpp:576-579), so the readout jumps by the
 *    old TLO. Blocked; the L20 equivalent is suggested.
 *  - `G10 L20 Pn` computes the new offset from the *active* WCS's work position (Robot.cpp:583-590),
 *    so for a WCS that is not active it adds to the stored value instead of replacing it. Blocked
 *    unless n is 0 or the active WCS's number.
 *  - `M6 Tn` with Tn already the active tool does nothing (ATCHandler.cpp:2042): no swap, no
 *    length measurement. Confirm, with the reason.
 */
function firmwareQuirks(ctx: LineCtx, t: string, parsed: ParsedLine): void {
  const { w, out } = ctx;
  let isG10 = false;
  let l: number | undefined;
  if (parsed.kind === "gcode") {
    isG10 = parsed.words.some((wd) => wd.letter === "G" && Math.round(wd.value * 10) === 100);
    l = wordVal(parsed, "L");
  } else if (parsed.kind === "error") {
    const u = t.toUpperCase();
    isG10 = /G\s*0*10(?![\d.])/.test(u);
    const lm = /L\s*(\d+)/.exec(u);
    l = lm ? Number(lm[1]) : undefined;
  }
  if (isG10 && l === 2) {
    out.push({ verdict: "blocked", category: "unsafe_offset", reason: g10L2Reason(w, t, parsed) });
  } else if (isG10 && l === 20) {
    const p = wordVal(parsed, "P") ?? 0;
    const st = w.p.state;
    const selects = parsed.kind === "gcode" && parsed.words.some((wd) => wd.letter === "G" && wd.value >= 54 && wd.value < 60);
    if (selects) {
      out.push({
        verdict: "blocked",
        category: "unsafe_offset",
        reason: `${code(t)} selects a WCS and stores an offset on the same line; put the WCS select (e.g. G55) on its own step first, then use G10 L20 P0`,
      });
    } else if (p !== 0) {
      const target = Number.isInteger(p) && p >= 1 && p <= FW_WCS.length ? FW_WCS[p - 1] : undefined;
      const active = w.activeKnown ? st.activeWcs : undefined;
      if (target === undefined || target !== active) {
        out.push({
          verdict: "blocked",
          category: "unsafe_offset",
          reason:
            `${code(t)} is a cumulative store into a non-active WCS: the Z1 computes G10 L20 P${fmtNum(p)} from the ` +
            `${active ?? "active (unknown)"} work position, so ${target ?? `P${fmtNum(p)}`} would be added to, not replaced. ` +
            `Select ${target ?? "the WCS"} first (its own step), then use G10 L20 P0`,
        });
      }
    }
  }

  // M6 Tn when Tn is already the active tool
  if (parsed.kind === "gcode" && parsed.words.some((wd) => wd.letter === "M" && Math.round(wd.value * 10) === 60)) {
    const tn = wordVal(parsed, "T");
    if (tn === undefined) {
      out.push({
        verdict: "confirm",
        category: "tool_change",
        reason: `${code(t)} has no T word on the same line; the Z1 firmware only acts on M6 with T (M6 Tn), so this may do nothing`,
      });
    } else if (w.tool !== undefined && tn === w.tool) {
      out.push({
        verdict: "confirm",
        category: "tool_change",
        reason: `T${fmtNum(tn)} is already the active tool, so the firmware will skip the change (no swap, no length measurement); use a forced change (M493.2 relabel first, e.g. M493.2 T-1, then M6 T${fmtNum(tn)})`,
      });
    }
  }
}

function g10L2Reason(w: World, t: string, parsed: ParsedLine): string {
  const base =
    `${code(t)} uses G10 L2, which is never sent: the Z1 stores the typed offset but also clears the tool length offset ` +
    `and re-bases REFMZ to the current tool, so the readout jumps by the old TLO (2026-11-29: Z jumped 10.569)`;
  const jump = wordVal(parsed, "Z") !== undefined && w.tlo !== undefined && Math.abs(w.tlo) > EPS ? ` Here Z would jump by ${fmtDist(w.tlo)} mm.` : "";
  // Suggest the L20 equivalent: the work value that gives the same stored offset at the current position.
  const st = w.p.state;
  const qs = w.q?.state;
  const known =
    (st.uncertain.position & XYZ) === 0 &&
    !w.noPosException &&
    (qs === undefined || (diffMask(st.mpos, qs.mpos) === 0 && diffMask(st.g92Offset, qs.g92Offset) === 0));
  const parts: string[] = [];
  if (known && parsed.kind === "gcode") {
    for (const ax of ["x", "y", "z"] as const) {
      const v = wordVal(parsed, ax.toUpperCase());
      if (v === undefined) continue;
      parts.push(`${ax.toUpperCase()}${fmtNum(st.mpos[ax] - st.g92Offset[ax] - v)}`);
    }
  }
  const p = wordVal(parsed, "P") ?? 0;
  const sel = p !== 0 && Number.isInteger(p) && p >= 1 && p <= FW_WCS.length ? ` (select ${FW_WCS[p - 1]} first if it is not active)` : "";
  const alt = parts.length > 0 ? `\`G10 L20 P0 ${parts.join(" ")}\`${sel}` : `\`G10 L20 P0\` with the work value you want at the current position${sel}`;
  return `${base}.${jump} Use the L20 equivalent instead: ${alt}, then re-read $# to check the readout`;
}

function fmtNum(v: number): string {
  const r = Math.round(v * 1000) / 1000;
  return String(Object.is(r, -0) ? 0 : r);
}

/** `changesToProbe`: the macro swaps to the probe itself, so only a failed signal check blocks. */
function probeGate(ctx: LineCtx, changesToProbe = false): void {
  const { w, out } = ctx;
  const pr = w.probe;
  const tool = w.tool !== undefined ? `T${fmtNum(w.tool)}` : "unknown";
  if (changesToProbe) {
    if (pr?.alive === false && (w.tool === 0 || w.tool === 9999) && ctx.cfg.requireProbeCheck !== false) {
      out.push({
        verdict: "blocked",
        category: "probe_not_ready",
        reason: "Probe signal check failed (M492.3): reseat, retry, or measure the probe on the tool setter (M491) before leveling",
      });
    }
    return;
  }
  if (pr === undefined) {
    out.push({
      verdict: "blocked",
      category: "probe_not_ready",
      reason: "Probe state unknown (the controller has not read the active tool), so probing is blocked; run a probe check first",
    });
  } else if (!pr.registered) {
    out.push({
      verdict: "blocked",
      category: "probe_not_ready",
      reason:
        `The machine has not registered the probe: the active tool is ${tool}, not T9999 (3D probe) or T0 (wired probe). ` +
        `Even with the probe in the spindle, the Z1 would use ${tool === "unknown" ? "the wrong tool" : tool}'s length (the 2026-11-28 crashes). ` +
        `Register it first (Register probe: M493.2 T9999, then M491 to measure it), then re-check`,
    });
  } else if (pr.alive === false && ctx.cfg.requireProbeCheck !== false) {
    out.push({
      verdict: "blocked",
      category: "probe_not_ready",
      reason:
        "Probe signal check failed (M492.3: probe dead or not set): reseat, retry, or test the probe input in diagnostics. " +
        "A probe touch clears it: measure the probe on the tool setter (M491). " +
        "For a probe that can't pass M492.3 on its own, turn off \"Block probing after a failed probe check\" in Settings → Safety",
    });
  }
}

interface Z1Code {
  /** "state": changes firmware state only (no motion, nothing to confirm), like an accessory. */
  kind: "probe" | "tool_change" | "laser" | "accessory" | "state" | "raw";
  name: string;
  text: string;
  /** The macro moves the machine (homed-gated in firmware). */
  motion?: boolean;
  /** The macro changes to the probe itself if a cutter is in (M495), so the probe needn't be registered yet. */
  changesToProbe?: boolean;
  /** M495 with O: also zeroes the active work origin's Z. */
  setsZero?: boolean;
  /** What the line leaves auto-leveling compensation as. */
  leveling?: "on" | "off";
  /** What the line leaves laser mode as. */
  laserMode?: boolean;
}

function levelingCode(l: NonNullable<ReturnType<typeof parseLevelingCommand>>): Z1Code {
  const { area: a, spec: s } = l;
  return {
    kind: "probe",
    name: "M495",
    motion: true,
    changesToProbe: true,
    setsZero: l.zeroZ,
    leveling: "on",
    text:
      `Auto-level (M495): probe a ${fmtNum(s.xPoints)} x ${fmtNum(s.yPoints)} grid over ${fmtNum(a.width)} x ${fmtNum(a.depth)} mm from X${fmtNum(a.x)} Y${fmtNum(a.y)} (work), ` +
      `${fmtNum(s.height)} mm above the surface between points, then turn on Z compensation. If a cutter is in, the Z1 first asks for the probe and measures it`,
  };
}

/** Grid-probing G codes (Smoothie's leveling strategy), which the interpreter doesn't model. */
function z1GCode(c: number): Z1Code | undefined {
  if (c === 290) return { kind: "probe", name: "G29", motion: true, text: "Probe a test grid (G29): moves and probes the surface, no compensation" };
  if (c === 310 || c === 320) {
    const name = c === 310 ? "G31" : "G32";
    return { kind: "probe", name, motion: true, leveling: "on", text: `Probe an auto-leveling grid (${name}) and turn on Z compensation` };
  }
  return undefined;
}

/**
 * `buffer <line>`: the firmware keeps the line and runs it when the next `play` starts, before the
 * file's first line (Player.cpp). Leveling (`M495 … A B I J H`) is checked like M495 itself.
 */
function bufferLine(ctx: LineCtx, inner: string): void {
  const { w, out } = ctx;
  const level = parseLevelingCommand(inner);
  if (level) {
    const z = levelingCode(level);
    if (!w.p.state.homed) {
      out.push({ verdict: "blocked", category: "unhomed_motion", reason: "The machine is not homed, so the queued auto-leveling would be skipped (and play ignored). Home first ($H)" });
    }
    probeGate(ctx, true);
    out.push({ verdict: "confirm", category: "probe", reason: `Queued for the next file, before its first line: ${z.text}` });
    if (level.zeroZ) out.push({ verdict: "confirm", category: "offset_write", reason: "The queued M495 also sets the active work origin's Z zero at the grid's first corner (O)" });
    w.leveling = "queued";
    return;
  }
  out.push({ verdict: "confirm", category: "raw", reason: `Queue ${code(inner.trim())} to run when the next file starts` });
  loseTrack(w);
}

const ACCESSORY_M = new Set([8210, 8220, 8010, 8020, 8110, 8120, 8310, 8320, 8410, 8420, 8510, 8520, 8610, 8620, 3310, 3320]);
/** Firmware modes and the probe laser: flags only, nothing moves (SimpleShell.cpp, Laser.cpp, ATCHandler.cpp). */
const MODE_M = new Map<number, string>([
  [3311, "Turn on auto blow: the spindle fan runs with the spindle (M331.1)"],
  [3321, "Turn off auto blow (M332.1)"],
  [3312, "Turn on auto bed clean: the Z1 sweeps the bed with suction when a job completes (M331.2)"],
  [3322, "Turn off auto bed clean (M332.2)"],
  [3314, "Turn on static electricity removal (M331.4)"],
  [3324, "Turn off static electricity removal (M332.4)"],
  [4940, "Turn on the wired probe's laser for a while (M494)"],
  [4941, "Turn on the wired probe's laser (M494.1)"],
  [4942, "Turn off the wired probe's laser (M494.2)"],
]);

/** Makera Z1 firmware M codes (value*10) that @spindlemate/gcode does not model. */
function z1MCode(c: number): Z1Code | undefined {
  const name = `M${c % 10 === 0 ? c / 10 : (c / 10).toFixed(1)}`;
  if (ACCESSORY_M.has(c)) return { kind: "accessory", name, text: `Switches an accessory (${name})` };
  const mode = MODE_M.get(c);
  if (mode !== undefined) return { kind: "state", name, text: mode };
  if (c === 4861) {
    return { kind: "raw", name, motion: true, text: "Clean the bed (M486.1): the head sweeps the bed in X and Y at its current Z with suction on" };
  }
  if (c === 4950 || c === 4953 || (c >= 4800 && c <= 4809)) {
    return { kind: "probe", name, text: `Run the Z1 probing routine ${name} (it moves the machine and probes)`, motion: true };
  }
  if (c === 4910) {
    return { kind: "tool_change", name, text: "Measure the active tool on the tool setter (M491): moves to the setter, probes, and sets TLO/TOOLMZ", motion: true };
  }
  if (c === 4932) return { kind: "tool_change", name, text: "Set the active tool number without measuring it (M493.2)" };
  if (c === 4923) {
    return { kind: "raw", name, text: "Check the probe signal (M492.3); the firmware halts (alarm 12) unless the probe triggered in the last 10 s" };
  }
  if (c === 4901 || c === 4902) {
    return { kind: "tool_change", name, text: c === 4901 ? `Wait for a manual tool change (${name})` : `Continue after the manual tool change (${name})` };
  }
  if (c === 3700 || c === 5610) return { kind: "state", name, leveling: "off", text: `Turn off auto-leveling compensation and clear its grid (${name})` };
  if (c === 3750) return { kind: "raw", name, leveling: "on", text: "Load the saved auto-leveling grid from the SD card and turn compensation on (M375)" };
  if (c === 3740) return { kind: "raw", name, text: "Save the auto-leveling grid to the SD card (M374)" };
  if (c === 3210) return { kind: "laser", name, laserMode: true, text: "Turn on laser mode (M321): changes to the laser (T8888) and shifts work Z by the laser's offset (G92)" };
  if (c === 3212) return { kind: "laser", name, laserMode: true, text: "Turn on laser mode, without the tool change or Z shift (M321.2)" };
  if (c === 3220) return { kind: "laser", name, laserMode: false, text: "Turn off laser mode (M322): back to the spindle, and clears the laser's Z shift (G92)" };
  if (c === 3222) return { kind: "laser", name, laserMode: false, text: "Turn off laser mode, keeping the Z shift (M322.2)" };
  if (c === 3230) return { kind: "laser", name, text: "Turn on the laser test beam (M323)" };
  if (c === 3240) return { kind: "laser", name, text: "Laser test (M324)" };
  return undefined;
}

/** Ask once per plan before cutting with a work origin whose Z zero predates a tool-setter reference move. */
function zRebasedFinding(ctx: LineCtx, wcs: string, category: "job_start" | "z_down"): void {
  const shift = ctx.w.zRebased.get(wcs);
  if (shift === undefined || ctx.w.zRebasedWarned.has(wcs)) return;
  ctx.w.zRebasedWarned.add(wcs);
  ctx.out.push({ verdict: "confirm", category, reason: zRebasedText(wcs as WcsName, shift) });
}

const LASER_TOOL = 8888;

/** Laser S as a percentage: the Z1 takes 0-1 (S0.3 = 30 %); larger values are taken as percent already. */
function laserPower(s: number): string {
  const pct = s <= 1 ? s * 100 : s;
  return `${Number(pct.toFixed(1))} %`;
}

function numStr(v: number): string {
  if (Number.isInteger(v)) return String(v);
  return v.toFixed(6).replace(/0+$/, "").replace(/\.$/, "");
}

function insideTravel(cfg: SafetyConfig, v: number, ax: "x" | "y" | "z"): boolean {
  const min = cfg.travel?.min?.[ax];
  const max = cfg.travel?.max?.[ax];
  // Written so NaN/undefined limits fail closed (outside).
  return finite(min) && finite(max) && v >= min - EPS && v <= max + EPS;
}

function travelFinding(cfg: SafetyConfig, pts: Vec4[], mask: AxisMask, t: string, midPath: boolean): Finding | undefined {
  for (const p of pts) {
    for (const ax of ["x", "y", "z"] as const) {
      if (mask & AXIS_BIT[ax]) continue;
      if (!insideTravel(cfg, p[ax], ax)) {
        const lo = cfg.travel?.min?.[ax], hi = cfg.travel?.max?.[ax];
        const A = ax.toUpperCase();
        const where = midPath ? "passes machine " + A + " " + fmtPos(p[ax]) + " mid-path" : "ends at machine " + A + " " + fmtPos(p[ax]);
        return {
          verdict: "blocked",
          category: "out_of_travel",
          reason: `${code(t)} would go past the machine's ${A} limit: it ${where}, but ${A} travel is ${String(lo)} to ${String(hi)} (machine)`,
        };
      }
    }
  }
  return undefined;
}

/**
 * Travel on the axes that depend on where an earlier probe stopped: `p` is the end with the probe at
 * its target, `q` with it at its start (undefined: not covered by the bound). Blocked when an axis is
 * out on the same side at both ends (so everywhere between); a confirm when it may be out.
 */
function boundedTravel(cfg: SafetyConfig, p: Vec4, q: Vec4 | undefined, mask: AxisMask, t: string): Finding | undefined {
  let maybe: { ax: "x" | "y" | "z"; v: number } | undefined;
  for (const ax of ["x", "y", "z"] as const) {
    if (!(mask & AXIS_BIT[ax])) continue;
    const lo = cfg.travel?.min?.[ax], hi = cfg.travel?.max?.[ax];
    if (!finite(lo) || !finite(hi)) return travelFinding(cfg, [p], XYZ & ~AXIS_BIT[ax], t, false);
    const below = (v: number) => v < lo - EPS, above = (v: number) => v > hi + EPS;
    if (q !== undefined && ((below(p[ax]) && below(q[ax])) || (above(p[ax]) && above(q[ax])))) {
      const f = travelFinding(cfg, [p], XYZ & ~AXIS_BIT[ax], t, false);
      return f && { ...f, reason: f.reason + BOUND_NOTE };
    }
    if (maybe === undefined) {
      if (!insideTravel(cfg, p[ax], ax)) maybe = { ax, v: p[ax] };
      else if (q !== undefined && !insideTravel(cfg, q[ax], ax)) maybe = { ax, v: q[ax] };
    }
  }
  if (maybe === undefined) return undefined;
  const A = maybe.ax.toUpperCase();
  return {
    verdict: "confirm",
    category: "uncertain_position",
    reason:
      `${code(t)} may go past the machine's ${A} limit, depending on where the earlier probe stopped: it may reach machine ${A} ${fmtPos(maybe.v)}, ` +
      `but ${A} travel is ${String(cfg.travel?.min?.[maybe.ax])} to ${String(cfg.travel?.max?.[maybe.ax])} (machine)`,
    prompt: `${code(t)} may go past the machine's ${A} limit, depending on where the earlier probe stopped`,
  };
}

function pathPoints(m: Move): Vec4[] {
  const out: Vec4[] = [];
  const p = m.path;
  if (!p) return out;
  for (let i = 0; i + 3 < p.length; i += 4) out.push({ x: p[i]!, y: p[i + 1]!, z: p[i + 2]!, a: p[i + 3]! });
  return out;
}

interface MovesResult {
  /** A move depended on the probe bound in a way it cannot cover: collapse it after this line. */
  collapse: boolean;
  /** This line was a single probe from a fully known position: start a bound after it. */
  bound: { from: Vec4; moved: AxisMask } | undefined;
}

/** Moves the probe bound covers: straight segments, so their checks are worst at one of the two ends. */
const BOUNDABLE = new Set<Move["kind"]>(["rapid", "feed", "jog", "probe", "home"]);

function analyzeMoves(ctx: LineCtx, t: string, before: MachineState, r: StepResult, rs: StepResult, rq: StepResult | undefined): MovesResult {
  const { w, cfg, out } = ctx;
  const res: MovesResult = { collapse: false, bound: undefined };
  const moves = r.moves;
  // With a bound active, `q` must emit the same moves; otherwise the line is not covered by it.
  const qSame = rq === undefined || rq.moves.length === moves.length;
  if (!qSame) res.collapse = true;
  if (moves.length === 0) return res;
  const same = rs.moves.length === moves.length;
  const startMask = before.uncertain.position & XYZ;
  const endMask = r.state.uncertain.position & XYZ;
  const st = r.state;
  const offUnc = (st.uncertain.wcs[st.activeWcs] | st.uncertain.g92 | st.uncertain.toolOffset) & XYZ;
  const clr = cfg.clearanceZ - cfg.clearanceTolerance;
  let prevTo = startMask;
  let unhomedReported = false;
  let travelReported = false;
  let maybeTravelReported = false;

  for (let i = 0; i < moves.length; i++) {
    const m = moves[i]!;
    const sm = same ? rs.moves[i] : undefined;
    const last = i === moves.length - 1;
    const fromMask = (i === 0 ? startMask : prevTo) | (sm ? diffMask(m.from, sm.from) : XYZ);
    const toMask = ((last ? endMask : startMask | endMask) | (sm ? diffMask(m.to, sm.to) : XYZ)) & XYZ;
    prevTo = toMask;
    // Probe bound: the same move with the probe stopped at its start. bFrom/bTo: axes that depend on
    // where it stopped (XYZ when `q` did something different, which also collapses the bound).
    const qm = rq !== undefined && qSame ? rq.moves[i] : undefined;
    const bFrom = rq === undefined ? 0 : qm ? diffMask(m.from, qm.from) : XYZ;
    const bTo = rq === undefined ? 0 : qm ? diffMask(m.to, qm.to) : XYZ;
    const bnd = bFrom | bTo;
    const boundOk = bnd === 0 || (qm !== undefined && BOUNDABLE.has(m.kind) && !m.path && !qm.path);
    if (!boundOk) res.collapse = true;

    if (m.kind !== "home" && !wasHomedAt(before, moves, i) && !unhomedReported) {
      unhomedReported = true;
      out.push({
        verdict: "blocked",
        category: "unhomed_motion",
        reason: `The machine is not homed, so ${code(t)} would move it without known limits. Home first ($H)`,
      });
    }

    // Travel: endpoint (and arc path when the arc is fully known). Probes: the commanded target.
    if (!travelReported) {
      const tMask = m.kind === "probe" ? (startMask | offUnc | (sm ? diffMask(m.to, sm.to) : XYZ)) & XYZ : toMask;
      // Axes that do not depend on where the probe stopped: checked as before.
      let f = travelFinding(cfg, [m.to], tMask | bTo, t, false);
      if (!f && bTo !== 0) {
        const bt = boundedTravel(cfg, m.to, qm?.to, bTo & ~tMask, t);
        if (bt?.verdict === "blocked") f = bt;
        else if (bt && !maybeTravelReported) {
          // Out of travel for only part of the range: unknown, as without the bound (the executor
          // re-checks the step from the live position), and the bound ends here.
          maybeTravelReported = true;
          res.collapse = true;
          out.push(bt);
        }
      }
      if (!f && m.path && (fromMask | toMask | bnd) === 0) f = travelFinding(cfg, pathPoints(m), 0, t, true);
      if (f) {
        travelReported = true;
        out.push(f);
      }
    }

    if (m.kind === "home") {
      // Homing re-establishes the position, so the snapshot-unknown rule no longer applies.
      w.noPosException = false;
      continue;
    }

    if (Math.abs(m.to.a - m.from.a) > EPS) out.push(rotation(ctx, m, t, before, r, fromMask | toMask | bnd));

    if (m.kind === "probe") {
      probeGate(ctx);
      const known = (fromMask | bFrom) === 0;
      const toSurface =
        known && bnd === 0 && !w.noPosException && sm !== undefined && diffMask4(m.to, sm.to) === 0 && spindleOff(before, r)
          ? probeToSurface(ctx, m)
          : undefined;
      out.push(toSurface ?? { verdict: "confirm", category: "probe", reason: probeText(m, known) });
      probeDirection(ctx, m, t);
      if (!known) {
        out.push({
          verdict: "confirm",
          category: "uncertain_position",
          reason: `The probe in ${code(t)} starts where the machine position isn't known, so its path can't be checked`,
          prompt: "",
        });
      } else if (
        moves.length === 1 &&
        rq === undefined &&
        !w.noPosException &&
        r.warnings.length === 0 &&
        sm !== undefined &&
        diffMask4(m.to, sm.to) === 0 &&
        Math.abs(m.to.a - m.from.a) <= EPS
      ) {
        // Known start and target: the stop point is bounded by the segment (see "Probe bounds").
        const moved = diffMask(m.from, m.to);
        if (moved !== 0 && (r.state.uncertain.position & XYZ) === moved) res.bound = { from: m.from, moved };
      }
      continue;
    }

    const unc = fromMask | toMask;
    if (unc !== 0) {
      const zOnly =
        Math.abs(m.to.x - m.from.x) <= EPS &&
        Math.abs(m.to.y - m.from.y) <= EPS &&
        ((fromMask ^ toMask) & (X | Y)) === 0 &&
        (!sm || (Math.abs(sm.to.x - sm.from.x) <= EPS && Math.abs(sm.to.y - sm.from.y) <= EPS)) &&
        m.kind !== "arc";
      // With a bound, the other end must be a Z-only rise to at/above clearance too.
      const qUp =
        bnd === 0 ||
        (boundOk &&
          qm !== undefined &&
          Math.abs(qm.to.x - qm.from.x) <= EPS &&
          Math.abs(qm.to.y - qm.from.y) <= EPS &&
          qm.to.z >= clr &&
          insideTravel(cfg, qm.to.z, "z"));
      if (!w.noPosException && zOnly && qUp && (toMask & Z) === 0 && m.to.z >= clr && insideTravel(cfg, m.to.z, "z")) {
        out.push({
          verdict: "auto",
          category: "z_up",
          reason: `Raises the head to machine Z ${fmtPos(qm ? Math.min(m.to.z, qm.to.z) : m.to.z)} (at or above the safe travel height) from an unknown height`,
        });
      } else {
        out.push({
          verdict: "confirm",
          category: "uncertain_position",
          reason: `Can't check ${code(t)}: the machine's ${axesList(unc)} position isn't known here, so where it goes and what it passes over can't be checked`,
          prompt: `${code(t)} runs unchecked: the machine's ${axesList(unc)} position isn't known here`,
        });
      }
    } else if (!boundOk) {
      // Depends on where an earlier probe stopped, in a way the bound does not cover (arc, or a
      // different sequence of moves): unknown, exactly as without the bound.
      out.push({
        verdict: "confirm",
        category: "uncertain_position",
        reason: `Can't check ${code(t)}: its ${axesList(bnd)} position depends on where the earlier probe stopped, so where it goes and what it passes over can't be checked`,
        prompt: `${code(t)} runs unchecked: its ${axesList(bnd)} position depends on where the earlier probe stopped`,
      });
    } else {
      // Work coordinates are shown only when the offset is the same in every world.
      const frameKnown = offUnc === 0 && sm !== undefined && diffMask(m.offset, sm.offset) === 0 && (qm === undefined || diffMask(m.offset, qm.offset) === 0);
      const frame: Frame | undefined = frameKnown ? { wcs: st.activeWcs, offset: m.offset } : undefined;
      if (bnd !== 0 && qm !== undefined) boundedGeometry(ctx, m, qm, clr, frame);
      else {
        const g: Finding[] = [];
        geometry({ ...ctx, out: g }, m, clr, frame);
        out.push(...(!w.noPosException && !m.uncertain && spindleOff(before, r) ? aboveSurface(ctx, m, g) : g));
      }
      if (m.uncertain) {
        out.push({
          verdict: "confirm",
          category: "unknown",
          reason: `The path of ${code(t)} cannot be fully predicted (G28/G30 or a canned cycle)`,
        });
      }
    }
  }
  return res;
}

/**
 * geometry() for a straight move whose position depends on where an earlier probe stopped: `m` is the
 * move with the probe at its target, `qm` with it at its start. Every point in between is a convex
 * combination, so Z-down, XY motion and the minimum Z are worst at one end (see "Probe bounds"). Uses
 * the worse end's findings, plus any category only the other end raises.
 */
function boundedGeometry(ctx: LineCtx, m: Move, qm: Move, clr: number, frame: Frame | undefined): void {
  const a: Finding[] = [];
  const b: Finding[] = [];
  geometry({ ...ctx, out: a }, m, clr, frame);
  geometry({ ...ctx, out: b }, qm, clr, frame);
  const score = (fs: Finding[]): number => {
    let s = 0;
    for (const f of fs) s = Math.max(s, RANK[f.verdict] * 100 + (f.verdict === "auto" ? 0 : fs.length));
    return s;
  };
  const [worse, other] = score(b) > score(a) ? [b, a] : [a, b];
  const cats = new Set(worse.map((f) => f.category));
  const picked = [...worse, ...other.filter((f) => f.verdict !== "auto" && !cats.has(f.category))];
  for (const f of picked) {
    ctx.out.push({ ...f, reason: f.reason + BOUND_NOTE, ...(f.prompt !== undefined && f.prompt !== "" ? { prompt: f.prompt + BOUND_NOTE } : {}) });
  }
}

/** Homed state at the start of move i (homing moves within the line count). */
function wasHomedAt(before: MachineState, moves: Move[], i: number): boolean {
  if (before.homed) return true;
  for (let k = 0; k < i; k++) if (moves[k]!.kind === "home") return true;
  return false;
}

/** `known`: the start is known, so the machine coordinates it runs between can be shown. */
function probeText(m: Move, known = false): string {
  const d = { x: m.to.x - m.from.x, y: m.to.y - m.from.y, z: m.to.z - m.from.z };
  const dist = Math.hypot(d.x, d.y, d.z);
  const moved = (["x", "y", "z"] as const).filter((a) => Math.abs(d[a]) > EPS);
  // "down", "left (-X)", "right (+X) and toward the back (+Y)": Z alone needs no sign.
  const dir =
    moved.length === 0 ? "in place" : moved.length === 1 && moved[0] === "z" ? (d.z < 0 ? "down" : "up") : moved.map((a) => dirWord(a, d[a])).join(" and ");
  const feed = m.feed !== null && m.feed > 0 ? ` at ${fmtDist(m.feed)} mm/min` : "";
  const span = known && moved.length > 0 ? ` (machine ${moved.map((a) => `${a.toUpperCase()} ${fmtPos(m.from[a])} → ${fmtPos(m.to[a])}`).join(", ")})` : "";
  return `Probes ${dir} up to ${fmtDist(dist)} mm${feed}${span}`;
}

/** The words a step uses about itself, to check a probe's direction against. */
function stepText(step: StepInput): string {
  const parts = [step?.description, step?.confirmPrompt, step?.expect].filter((x): x is string => typeof x === "string");
  return parts.join(" \n ").toLowerCase().replace(/[−–]/g, "-");
}

// "up" as a direction, not "up to 10 mm", "set up" or "back up".
const SAYS_UP = /(?<!\bset |\bpick |\bback )\bup\b(?!\s+to\b)|\bupwards?\b|\bunderside\b|\+z\b/;
const SAYS_DOWN = /\bdown(?:ward|wards)?\b|\blower(?:s|ing)?\b|\bdescend|\bonto\b|-z\b/;

/**
 * On the Z1, G38 axis words are a signed distance from where the probe is, so a sign slip (a target
 * written as a distance) sends the probe the wrong way. Refuse a probe that goes up when the step
 * doesn't say up, and one whose words name the other direction (Z, or an explicit ±X / ±Y).
 */
function probeDirection(ctx: LineCtx, m: Move, t: string): void {
  const d = { x: m.to.x - m.from.x, y: m.to.y - m.from.y, z: m.to.z - m.from.z };
  const text = ctx.text;
  const hint = "On the Z1, G38 axis words are a distance from where the probe is, not a target: G38.2 Z-10 probes 10 mm down. Write the sign the step's words say";
  const refuse = (reason: string) => ctx.out.push({ verdict: "blocked", category: "direction_mismatch", reason: `${reason}. ${hint}` });
  if (d.z > EPS) {
    if (!SAYS_UP.test(text)) refuse(`${code(t)} probes UP ${fmtDist(d.z)} mm (+Z), but the step doesn't say it goes up${SAYS_DOWN.test(text) ? " (it says down)" : ""}`);
  } else if (d.z < -EPS && SAYS_UP.test(text) && !SAYS_DOWN.test(text)) {
    refuse(`${code(t)} probes DOWN ${fmtDist(-d.z)} mm, but the step says up`);
  }
  for (const a of ["x", "y"] as const) {
    if (Math.abs(d[a]) <= EPS) continue;
    const plus = new RegExp(`\\+${a}\\b`).test(text);
    const minus = new RegExp(`-${a}\\b`).test(text);
    const A = a.toUpperCase();
    if (d[a] > 0 && minus && !plus) refuse(`${code(t)} probes toward +${A}, but the step says -${A}`);
    if (d[a] < 0 && plus && !minus) refuse(`${code(t)} probes toward -${A}, but the step says +${A}`);
  }
}

// ------------------------------------------------------------------ known surfaces, A axis

/** TLO values from different reads differ in the last digit (status 3 dp, `$#` 4 dp). */
const TLO_TOL = 0.005;

/** A knob from the config, or its default when missing or not a non-negative number. */
function knob(cfg: SafetyConfig, k: keyof typeof TRUST_DEFAULTS): number {
  const v: unknown = cfg[k];
  return finite(v) && v >= 0 ? v : TRUST_DEFAULTS[k];
}

const spindleOff = (before: MachineState, r: StepResult): boolean => before.spindle === "off" && r.state.spindle === "off";

/** Tops the world may use right now: same tool and TLO as the touch, young enough, and not turned off. */
function liveTops(ctx: LineCtx): KnownSurface[] {
  const { w, cfg } = ctx;
  if (cfg.useKnownSurfaces === false || w.knownOff || w.tool === undefined || w.tlo === undefined) return [];
  const ttl = knob(cfg, "surfaceTtlMs");
  // A touch "from the future" (clock skew) counts as just now, up to a minute.
  return w.surfaces.filter(
    (s) => s.normal === "+z" && s.tool === w.tool && Math.abs(s.tlo - w.tlo!) <= TLO_TOL && w.time - s.at <= ttl && s.at - w.time <= 60_000,
  );
}

/** XY distance from point p to the segment a-b. */
function segDist(p: Vec3, a: Vec4, b: Vec4): number {
  const dx = b.x - a.x, dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  const k = len2 < EPS * EPS ? 0 : Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2));
  return Math.hypot(p.x - (a.x + k * dx), p.y - (a.y + k * dy));
}

/**
 * The top that governs a straight XY path from a to b: there must be a touch whose radius holds the
 * whole path (both ends: the disc is convex), and the result is the highest top whose radius the
 * path comes near, so a taller neighbour is never ignored.
 */
function governingTop(ctx: LineCtx, a: Vec4, b: Vec4): KnownSurface | undefined {
  const rad = knob(ctx.cfg, "surfaceRadius");
  const tops = liveTops(ctx);
  const holds = tops.some((s) => Math.hypot(a.x - s.point.x, a.y - s.point.y) <= rad + EPS && Math.hypot(b.x - s.point.x, b.y - s.point.y) <= rad + EPS);
  if (!holds) return undefined;
  let best: KnownSurface | undefined;
  for (const s of tops) if (segDist(s.point, a, b) <= rad + EPS && (best === undefined || s.point.z > best.point.z)) best = s;
  return best;
}

function hhmm(at: number): string {
  const d = new Date(at);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}
const topText = (s: KnownSurface): string => `the top measured ${hhmm(s.at)} (machine Z ${fmtPos(s.point.z)})`;

/**
 * geometry()'s findings for a fully known straight move, with its "moves down" / "below clearance"
 * confirms turned into autos when the whole move stays `surfaceClearance` above a known top.
 */
function aboveSurface(ctx: LineCtx, m: Move, g: Finding[]): Finding[] {
  const asks = (f: Finding) => f.verdict === "confirm" && (f.category === "z_down" || f.category === "xy_below_clearance");
  if (!g.some(asks) || (m.kind !== "rapid" && m.kind !== "feed") || m.path) return g;
  const top = governingTop(ctx, m.from, m.to);
  if (top === undefined) return g;
  const above = Math.min(m.from.z, m.to.z) - top.point.z;
  if (above < knob(ctx.cfg, "surfaceClearance") - EPS) return g;
  const why = `safe: it stays ${above.toFixed(1)} mm above ${topText(top)}`;
  return g.map((f) => (asks(f) ? { verdict: "auto", category: f.category, reason: `${f.reason}; ${why}`, prompt: "" } : f));
}

/** A Z-down probe from above a known top whose travel ends at most `probeOvertravel` past it. */
function probeToSurface(ctx: LineCtx, m: Move): Finding | undefined {
  const pr = ctx.w.probe;
  if (pr === undefined || !pr.registered || pr.alive === false) return undefined;
  const flat = Math.abs(m.to.x - m.from.x) <= EPS && Math.abs(m.to.y - m.from.y) <= EPS && Math.abs(m.to.a - m.from.a) <= EPS;
  if (!flat || !(m.to.z < m.from.z - EPS)) return undefined;
  const top = governingTop(ctx, m.from, m.to);
  if (top === undefined || m.from.z < top.point.z - EPS) return undefined;
  const past = top.point.z - m.to.z;
  const over = knob(ctx.cfg, "probeOvertravel");
  if (past > over + EPS) return undefined;
  const ends = past >= 0 ? `ends ${past.toFixed(1)} mm past` : `ends ${(-past).toFixed(1)} mm short of`;
  return { verdict: "auto", category: "probe", reason: `${probeText(m, true)}; safe: ${ends} ${topText(top)}, within the ${fmtDist(over)} mm overtravel` };
}

/**
 * An A move: runs without asking when the tip stays more than (turning radius + rotaryClearance)
 * above the A axis for the whole move. The turning radius is the stock's, but never less than
 * `rotaryMinRadius` (the chuck and jaws turn too). `unc`: axes whose position is not known.
 */
function rotation(ctx: LineCtx, m: Move, t: string, before: MachineState, r: StepResult, unc: AxisMask): Finding {
  const { w, cfg } = ctx;
  const turn = `${code(t)} rotates the A axis (${fmtPos(m.from.a)}° → ${fmtPos(m.to.a)}°)`;
  const rot = w.rotary;
  if (rot === undefined || w.knownOff || w.noPosException || (unc & Z) !== 0 || m.uncertain || (m.kind !== "rapid" && m.kind !== "feed" && m.kind !== "jog")) {
    return { verdict: "confirm", category: "unknown", reason: `${turn}, which the safety checker does not model` };
  }
  const radius = Math.max(rot.stockRadius, knob(cfg, "rotaryMinRadius"));
  const need = radius + knob(cfg, "rotaryClearance");
  const minZ = Math.min(m.from.z, m.to.z, ...pathPoints(m).map((p) => p.z));
  const above = minZ - rot.axisZ;
  const what = `${fmtDist(radius)} mm turning radius (${rot.stockRadius >= radius ? "the stock" : "chuck allowance"}) + ${fmtDist(need - radius)} mm`;
  if (above > need + EPS && spindleOff(before, r)) {
    return { verdict: "auto", category: "a_rotation", reason: `${turn}; safe: the tool tip stays ${above.toFixed(1)} mm above the A axis (${rot.from}), more than ${what}` };
  }
  const spin = spindleOff(before, r) ? "" : " with the spindle on";
  return {
    verdict: "confirm",
    category: "unknown",
    reason: `${turn}${spin} with the tool tip ${above.toFixed(1)} mm above the A axis (${rot.from}); running without asking needs more than ${what}`,
  };
}

function geometry(ctx: LineCtx, m: Move, clr: number, frame: Frame | undefined): void {
  const { out } = ctx;
  const pts = [m.from, ...pathPoints(m), m.to];
  let minZ = Infinity;
  let maxXY = 0;
  for (const p of pts) {
    minZ = Math.min(minZ, p.z);
    maxXY = Math.max(maxXY, Math.hypot(p.x - m.from.x, p.y - m.from.y));
  }
  const down = m.from.z - minZ;
  const dx = m.to.x - m.from.x, dy = m.to.y - m.from.y;
  const xy = Math.hypot(dx, dy);
  const movesXY = maxXY > EPS;
  const arc = m.kind === "arc" || m.path !== undefined;
  const xyText = !arc
    ? xyMoveText(dx, dy)
    : xy > EPS
      ? `along an arc, ending ${xyMoveText(dx, dy)}`
      : `around a circle up to ${fmtDist(maxXY)} mm across`;
  const at = (z: number): Vec4 => ({ ...m.to, z });
  if (down > EPS) {
    const span = `from machine Z ${fmtPos(m.from.z)} to ${fmtPos(minZ)}${workNote(frame, ["z"], at(minZ))}`;
    out.push({
      verdict: "confirm",
      category: "z_down",
      reason: movesXY ? `Lowers the head ${fmtDist(down)} mm while moving ${xyText}, ${span}` : `Lowers the head ${fmtDist(down)} mm, ${span}`,
    });
  }
  if (movesXY) {
    if (!(minZ >= clr)) {
      const zMoves = Math.abs(m.to.z - m.from.z) > EPS || down > EPS;
      out.push({
        verdict: "confirm",
        category: "xy_below_clearance",
        reason:
          `Moves ${xyText} below the safe travel height, with the head ${zMoves ? "going down to" : "at"} machine Z ${fmtPos(minZ)}` +
          `${workNote(frame, ["z"], at(minZ))}; safe travel is machine Z ${fmtPos(ctx.cfg.clearanceZ)} or higher`,
        ...(down > EPS ? { prompt: "" } : {}),
      });
    } else {
      out.push({
        verdict: "auto",
        category: "xy_at_clearance",
        reason: `Moves ${xyText} at safe travel height (machine Z ${fmtPos(minZ)}), to machine X ${fmtPos(m.to.x)} Y ${fmtPos(m.to.y)}${workNote(frame, ["x", "y"], m.to)}`,
      });
    }
  } else if (down <= EPS && m.to.z - m.from.z > EPS) {
    out.push({
      verdict: "auto",
      category: "z_up",
      reason: `Raises the head ${fmtDist(m.to.z - m.from.z)} mm, from machine Z ${fmtPos(m.from.z)} to ${fmtPos(m.to.z)}${workNote(frame, ["z"], m.to)}`,
    });
  }
}

// ------------------------------------------------------------------ step / plan

const promptFragments = new WeakMap<StepVerdict, string[]>();

function toLines(step: StepInput): string[] {
  const g: unknown = (step as Partial<StepInput> | null | undefined)?.gcode;
  const arr: unknown[] = Array.isArray(g) ? g : typeof g === "string" ? [g] : [];
  const out: string[] = [];
  for (const l of arr) {
    const s = typeof l === "string" ? l : String(l);
    for (const part of s.split(/\r\n|\r|\n/)) out.push(part);
  }
  return out;
}

function finalize(findings: Finding[], cfg: SafetyConfig, predictedEnd: Vec3 | undefined): StepVerdict {
  const confirm: unknown = cfg.confirm;
  const toggles = typeof confirm === "object" && confirm !== null ? (confirm as Record<string, unknown>) : {};
  const fs = findings.map((f) => {
    if (f.verdict === "confirm" && f.category !== undefined && CONFIRMABLE.has(f.category) && toggles[f.category] === false) {
      return { verdict: "auto" as Verdict, category: f.category, reason: `${f.reason} (confirmation turned off in settings)`, prompt: "" };
    }
    return f;
  });
  let verdict: Verdict = "auto";
  const categories: RiskCategory[] = [];
  for (const f of fs) {
    if (RANK[f.verdict] > RANK[verdict]) verdict = f.verdict;
    if (f.category !== undefined && !categories.includes(f.category)) categories.push(f.category);
  }
  const ordered = [...fs].sort((a, b) => RANK[b.verdict] - RANK[a.verdict]);
  const reasons: string[] = [];
  for (const f of ordered) if (!reasons.includes(f.reason)) reasons.push(f.reason);
  const v: StepVerdict = { verdict, categories, reasons, predictedEnd };
  const frags: string[] = [];
  for (const f of ordered) {
    if (f.verdict === "auto") continue;
    const p = f.prompt ?? f.reason;
    if (p !== "" && !frags.includes(p)) frags.push(p);
  }
  promptFragments.set(v, frags);
  return v;
}

/** After these, the plan no longer trusts surfaces or the rotary geometry from the snapshot. */
const FORGETS = new Set<RiskCategory>(["tool_change", "homing", "job_start", "raw"]);

function predicted(w: World): Vec3 | undefined {
  const a = w.p.state, b = w.s.state;
  if ((a.uncertain.position & XYZ) !== 0 || diffMask(a.mpos, b.mpos) !== 0) return undefined;
  // Still depends on where a probe stopped: not predictable (the executor skips its deviation check).
  if (w.q !== undefined && diffMask(a.mpos, w.q.state.mpos) !== 0) return undefined;
  return { x: a.mpos.x, y: a.mpos.y, z: a.mpos.z };
}

function classifyInWorld(w: World, step: StepInput, cfg: SafetyConfig): StepVerdict {
  if (w.broken !== undefined) {
    return finalize([{ verdict: "blocked", category: "unknown", reason: `Cannot classify after an earlier internal error (${w.broken})` }], cfg, undefined);
  }
  try {
    const ctx: LineCtx = { w, cfg, out: [], text: stepText(step) };
    for (const line of toLines(step)) {
      const n0 = ctx.out.length;
      runLine(ctx, line);
      // also catches findings pushed after the moves (and the shell-line early returns)
      if (ctx.out.slice(n0).some((f) => f.category !== undefined && FORGETS.has(f.category))) w.knownOff = true;
    }
    return finalize(ctx.out, cfg, predicted(w));
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    w.broken = msg;
    return finalize([{ verdict: "blocked", category: "unknown", reason: `Safety classifier internal error: ${msg}` }], cfg, undefined);
  }
}

/** Classifies one step from a live snapshot (the executor calls this right before running a step). */
export function classifyStep(snapshot: SafetySnapshot, step: StepInput, config: SafetyConfig): StepVerdict {
  let w: World;
  try {
    w = makeWorld(snapshot);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return finalize([{ verdict: "blocked", category: "unknown", reason: `Safety classifier internal error: ${msg}` }], config, undefined);
  }
  return classifyInWorld(w, step, config);
}

/** Classifies a whole plan, chaining the predicted machine state from step to step. */
export function classifyPlan(snapshot: SafetySnapshot, steps: StepInput[], config: SafetyConfig): ClassifiedPlan {
  const list: StepInput[] = Array.isArray(steps) ? steps : [];
  let w: World | undefined;
  try {
    w = makeWorld(snapshot);
  } catch {
    w = undefined;
  }
  const out: StepVerdict[] = [];
  let verdict: Verdict = "auto";
  for (const step of list) {
    const v =
      w === undefined
        ? finalize([{ verdict: "blocked", category: "unknown", reason: "Safety classifier internal error (bad snapshot)" }], config, undefined)
        : classifyInWorld(w, step, config);
    out.push(v);
    if (RANK[v.verdict] > RANK[verdict]) verdict = v.verdict;
  }
  return { steps: out, verdict };
}

// ------------------------------------------------------------------ confirm prompt

const cap = (s: string): string => (s.length === 0 ? s : s[0]!.toUpperCase() + s.slice(1));

function joinFragments(frags: string[]): string {
  // Later fragments continue the sentence: "Starts the spindle…; lowers the head…" (but not "M6", "G54").
  const shown = frags.slice(0, 3).map((f, i) => (i === 0 ? cap(f) : /^[A-Z][a-z]/.test(f) ? f[0]!.toLowerCase() + f.slice(1) : f));
  let s = shown.join("; ");
  if (frags.length > 3) s += `; and ${frags.length - 3} more`;
  return `${s}. Correct?`;
}

/**
 * Plain-English confirmation question for a step, e.g. "Now moving down 20 mm toward the stock
 * (Z -1.0 → -21.0 machine). Correct?". Uses the findings recorded when `verdict` was produced; for a
 * verdict that did not come from this module (e.g. deserialized), re-derives them from `start`.
 */
export function defaultConfirmPrompt(step: StepInput, verdict: StepVerdict, start: Vec3 | undefined): string {
  try {
    let frags = promptFragments.get(verdict);
    if (frags === undefined && isVec3(start)) {
      const v = classifyStep(
        { mpos: start, homed: true, activeWcs: "G54", wcsOffsets: {}, toolOffsetZ: 0, state: "Idle", tool: undefined, probe: { registered: true, alive: undefined } },
        step,
        { clearanceZ: -1, clearanceTolerance: 0.05, travel: { min: { x: -1e9, y: -1e9, z: -1e9 }, max: { x: 1e9, y: 1e9, z: 1e9 } }, confirm: {}, denylist: [], positionTolerance: 0.1 },
      );
      frags = promptFragments.get(v);
    }
    if (frags !== undefined && frags.length > 0) return joinFragments(frags);
    const reasons = Array.isArray(verdict?.reasons) ? verdict.reasons.filter((r) => typeof r === "string") : [];
    if (reasons.length > 0) return joinFragments(reasons);
    const d = typeof step?.description === "string" && step.description.trim() !== "" ? step.description.trim().replace(/[.?!]+$/, "") : "Run this step";
    return `${cap(d)}. Correct?`;
  } catch {
    return "Run this step? Correct?";
  }
}
