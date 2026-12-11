import type { Travel, Vec3 } from "makera-z1";
/**
 * Plan / step contract shared by the safety classifier, plan executor, copilot, MCP and web UI.
 *
 * A Plan is a list of Steps. Each step is plain English + G-code lines. The deterministic safety
 * classifier (not the LLM) assigns each step a verdict: auto (runs without asking), confirm (pauses
 * for Will with a plain-English question) or blocked (never runs; the plan is rejected).
 */

export type PlanSource = "ui" | "copilot" | "mcp";
export type Verdict = "auto" | "confirm" | "blocked";
export type ApprovalMode = "per_step" | "plan_with_checkpoints" | "plan_and_chain";

/** Why a step got its verdict. One step can hit several categories; the strictest verdict wins. */
export type RiskCategory =
  | "read" // queries: ?, $#, diagnose, ls, version...
  | "z_up" // motion that only raises Z (XY unchanged)
  | "xy_at_clearance" // XY motion with Z at/above the clearance height for the whole move
  | "z_down" // any motion that lowers Z
  | "xy_below_clearance" // XY motion with Z below clearance
  | "probe" // G38.x
  | "spindle" // M3/M4 (spindle on)
  | "laser" // laser on (M321 or laser mode)
  | "offset_write" // G10, G92, WCS zeroing
  | "job_start" // play <file>
  | "homing" // $H, G28.2
  | "tool_change" // M6, T
  | "raw" // a console/shell command the copilot authored that is not on the read allowlist
  | "unknown" // the interpreter could not model the line (fails closed)
  | "out_of_travel" // predicted position outside machine travel (blocked)
  | "unhomed_motion" // motion while not homed (blocked, except homing itself)
  | "denylisted" // command on the denylist: config-set, dfu, config-default... (blocked)
  | "unsafe_offset" // G10 L2, or G10 L20 into a WCS that is not active: Z1 firmware quirks (blocked)
  | "probe_not_ready" // probing while the machine has not registered the probe, or its signal check failed (blocked)
  | "uncertain_position" // the start position is unknown, so the move cannot be checked
  | "direction_mismatch" // a probe goes the other way from what its step says, or up without saying so (blocked)
  | "a_rotation"; // an A-axis move with the tool tip clear of everything that turns

/** Categories whose confirm can be turned off in settings. Blocked categories are never toggleable. */
export type ConfirmCategory =
  | "z_down"
  | "xy_below_clearance"
  | "probe"
  | "spindle"
  | "laser"
  | "offset_write"
  | "job_start"
  | "homing"
  | "tool_change"
  | "raw"
  | "unknown";


export interface SafetyConfig {
  /**
   * Clean repeats ("earned trust"): `ask` = every confirm every time; `fewer_stops` (default) = a
   * verified repeat skips the confirms its original had; `run_when_asked` = also start it without an
   * approval click when Will asked for that, after 2 clean runs. Missing = fewer_stops.
   */
  repeats?: "ask" | "fewer_stops" | "run_when_asked" | undefined;
  /** Machine-coordinate Z at/above which XY moves are considered safe. Default: top of travel (-1). */
  clearanceZ: number;
  /** Tolerance (mm) when comparing Z to clearanceZ. Default 0.05. */
  clearanceTolerance: number;
  /** Machine travel envelope (machine coords, mm). Predicted positions outside it are blocked. */
  travel: Travel;
  /** Per-category confirm toggles. true = ask Will. Missing key = true (fail closed). */
  confirm: Partial<Record<ConfirmCategory, boolean>>;
  /**
   * Command prefixes that are always blocked (case-insensitive, matched against the first word of a
   * console/shell line, or the whole line for G/M code entries such as "M500").
   */
  denylist: string[];
  /** Allowed deviation (mm) between the predicted and actual position after a step. */
  positionTolerance: number;
  /**
   * Block probing after a failed probe signal check (M492.3 or alarm 12) until the probe makes
   * contact again. Missing = true (fail closed). false suits a probe that can't pass M492.3 on its
   * own: the firmware's check only passes within 10 s of a probe trigger.
   */
  requireProbeCheck?: boolean;
  /**
   * Trust surfaces measured by recent probe touches (see KnownSurface): a descent that stays
   * `surfaceClearance` above a measured top, or a probe toward it, runs without asking. Missing = true.
   */
  useKnownSurfaces?: boolean;
  /** How close (XY, mm) a move must stay to a touch point to use that surface. Default 3. */
  surfaceRadius?: number;
  /** How far (mm) above a measured top a descent must stop to run without asking. Default 2. */
  surfaceClearance?: number;
  /** How far (mm) past a measured top a probe may be set to travel and still run without asking. Default 3. */
  probeOvertravel?: number;
  /** A surface is forgotten this long (ms) after its touch. Default 30 min. */
  surfaceTtlMs?: number;
  /** Margin (mm) the tool tip must keep above what turns with A for a rotation to run without asking. Default 5. */
  rotaryClearance?: number;
  /**
   * Smallest radius (mm) assumed to turn with A, whatever the stock: covers the chuck and its jaws
   * (the Z1 module's chuck is about Ø56). Default 30.
   */
  rotaryMinRadius?: number;
}

/** What a step should capture into the plan's results once it finishes. */
export type CaptureSpec =
  | { kind: "probe"; name: string; axis: "x" | "y" | "z" } // last probe contact on this axis (machine coords)
  | { kind: "position"; name: string; frame: "machine" | "work" } // position after the step
  | { kind: "wcs"; name: string; wcs: string }; // offsets of a WCS (G54..G59) after the step

export interface StepInput {
  /** Plain English: what this step does and why. */
  description: string;
  /** G-code / console lines, sent in order. */
  gcode: string[];
  /** The proposer's own risk guess. Advisory only; the classifier decides. */
  risk?: "low" | "medium" | "high";
  /** What should be true after the step ("Z touches the stock top around Z=-60"). */
  expect?: string;
  /** Question shown when this step needs confirmation. The executor writes one if missing. */
  confirmPrompt?: string;
  /**
   * Wait for Will before this step, in every approval mode: the plan pauses showing this text
   * ("Push the probe tip and hold it, then press Continue"). Approving the plan doesn't count.
   * A step with only `waitFor` (no G-code) is a pure pause.
   */
  waitFor?: string;
  capture?: CaptureSpec;
}

export interface PlanInput {
  title: string;
  summary: string;
  steps: StepInput[];
  /** The Part step this plan does. When it ends cleanly, that step is marked done in the run, with the plan's captures. */
  forOp?: PlanForOp | undefined;
  /** The id of an earlier plan this one repeats. The server checks it; a verified repeat skips the confirms its original had. */
  repeatOf?: string | undefined;
  /** Will asked for the repeat to just run ("again, just do it"). Honoured only for a verified repeat with 2+ clean runs, when Settings allow it. */
  autoStart?: boolean | undefined;
}

/** What the server decided about a plan's `repeatOf`. */
export type PlanRepeat =
  | { verified: true; of: string; /** clean runs before this one, counting the original */ cleanRuns: number; changes: string[]; /** steps that skip their confirm */ trusted: number[]; autoStarted: boolean }
  | { verified: false; of: string; reason: string };

/** The machine when a plan started: a repeat must find it the same. */
export interface PlanRanWith {
  tool: number | undefined;
  toolOffsetZ: number;
  activeWcs: string;
  wcsOffset: Vec3 | undefined;
}

/** A Part run step a plan does: opId, and optionally which run and piece (default: the open run that has the step, its current piece). */
export interface PlanForOp {
  opId: string;
  runId?: string | undefined;
  piece?: number | undefined;
}

export interface StepVerdict {
  verdict: Verdict;
  categories: RiskCategory[];
  /** Plain-English reasons, one per finding. */
  reasons: string[];
  /** Predicted machine position after the step, if the classifier could predict it. */
  predictedEnd: Vec3 | undefined;
}

export type StepStatus = "pending" | "awaiting_confirm" | "running" | "done" | "failed" | "skipped";

export interface CapturedValue {
  name: string;
  value: number | Vec3 | Record<string, number>;
  at: number;
}

export interface PlanStep extends StepInput {
  index: number;
  verdict: StepVerdict;
  status: StepStatus;
  /** Lines the machine sent back while the step ran (text replies, probe results). */
  output: string[];
  captured: CapturedValue | undefined;
  error: string | undefined;
  startedAt: number | undefined;
  finishedAt: number | undefined;
  /**
   * The safety checker's own words for this step's confirm (what moves, where, how far). Shown
   * first, always: the proposer's `confirmPrompt` follows it and never replaces it.
   */
  checkerPrompt?: string;
  /** A verified repeat: this step's confirm is skipped while its live verdict stays repeatable. */
  trusted?: boolean | undefined;
}

/** The confirm text: the safety checker's words first, then the proposer's own question, quoted. */
export function confirmText(checker: string | undefined, own: string | undefined, fallback: string): string {
  if (checker === undefined || checker === "") return own ?? fallback;
  return own === undefined || own.trim() === "" ? checker : `${checker}\n\nThe plan asks: “${own.trim()}”`;
}

export type PlanStatus =
  | "rejected" // failed the classifier (blocked step); never shown for approval
  | "proposed" // waiting for Will to approve
  | "running"
  | "paused" // waiting on a confirm step, or paused by an alarm/probe fail/deviation/link loss/Stop
  | "done"
  | "failed"
  | "aborted"
  | "declined"; // Will said no

export type PauseReason =
  | { kind: "confirm"; step: number; prompt: string }
  | { kind: "alarm"; step: number; message: string }
  | { kind: "probe_failed"; step: number; message: string }
  | { kind: "deviation"; step: number; message: string }
  | { kind: "link_lost"; step: number; message: string }
  | { kind: "hold"; step: number; message: string }
  /** The server restarted while the plan was active. `partial`: the step had started, so some of it may have run. */
  | { kind: "restarted"; step: number; message: string; partial: boolean };

export interface Plan {
  id: string;
  source: PlanSource;
  /** Copilot conversation this plan belongs to, if any. */
  conversationId: string | undefined;
  title: string;
  summary: string;
  mode: ApprovalMode;
  status: PlanStatus;
  steps: PlanStep[];
  /** Index of the step running or waiting. */
  current: number | undefined;
  pause: PauseReason | undefined;
  /** Captured values by name. */
  results: Record<string, CapturedValue>;
  createdAt: number;
  updatedAt: number;
  /** Rejection or failure explanation. */
  message: string | undefined;
  /** The Part step this plan does (see PlanInput.forOp). */
  repeat?: PlanRepeat | undefined;
  ranWith?: PlanRanWith | undefined;
  forOp?: PlanForOp | undefined;
}

/** Minimal machine snapshot the classifier needs. Built from MachineStatus + offsets. */
export interface SafetySnapshot {
  /** Machine position, or undefined if unknown (disconnected). */
  mpos: Vec3 | undefined;
  homed: boolean;
  /** Active WCS name, e.g. "G54". */
  activeWcs: string;
  /** WCS offsets by name (machine = work + offset). Missing entries are treated as unknown. */
  wcsOffsets: Record<string, Vec3>;
  /** Tool length offset on Z (TLO), mm. */
  toolOffsetZ: number;
  /**
   * The temporary shift (G92) from `$#`, mm; work = machine - WCS - G92 - TLO. Laser mode (M321)
   * sets it to the laser's offset (Z -7 on Will's Z1). Missing = none.
   */
  g92Offset?: Vec3 | undefined;
  /**
   * Work origins whose Z zero predates a move of the tool setter's reference: origin -> mm that
   * tools measured since sit lower against it (see zRebasedText). Missing = none known.
   */
  zRebased?: Record<string, number> | undefined;
  /** SD path -> the work origins a library file selects (its stats), for warnings before it plays. */
  fileWcs?: Record<string, string[]> | undefined;
  /** Laser mode is on (status `L:`): `M3 S` fires the laser at that power instead of starting the spindle. Missing = unknown. */
  laserMode?: boolean | undefined;
  /** State string from the machine (Idle, Run, Alarm...). */
  state: string;
  /** Active tool number per the machine (status `T:` field). T9999 = 3D probe, T0 = wired probe. */
  tool: number | undefined;
  /**
   * Probe registration: `registered` = the active tool is a probe tool; `alive` = last M492.3 signal
   * check (undefined = not checked). Undefined = unknown, and probing is blocked (fail closed).
   */
  probe: { registered: boolean; alive: boolean | undefined } | undefined;
  /** When the snapshot was taken (ms since epoch), to age known surfaces. Missing = now. */
  time?: number;
  /** Surfaces measured by probe touches that the server still trusts (newest first). Missing = none. */
  surfaces?: KnownSurface[];
  /** What turns with A, if a rotary setup says so. Missing = unknown (A moves ask). */
  rotary?: RotarySnapshot;
  /**
   * Auto-leveling compensation is on (status `|O:`): every move gets a Z offset from a grid probed
   * earlier; `maxDelta` is that grid's range (highest minus lowest point), mm. It stays on until M370 or a reset. Missing = off.
   */
  leveling?: { maxDelta: number } | undefined;
  /**
   * SD files known to lower Z before they move over the work (at their start or right after an M6,
   * when the Z1 leaves the head over the tool setter): SD path -> the sentence saying where.
   * The checker asks before such a file plays.
   */
  fileEntries?: Record<string, string> | undefined;
}

/**
 * A surface a probe touched. `point` is the `[PRB:]` contact in machine coordinates (the spindle
 * position, not compensated for tool length), so it only describes the surface for the same
 * physical tool: the touch's tool number and TLO must still be active.
 */
export interface KnownSurface {
  point: Vec3;
  /** Outward normal of the touched face: "+z" = a top (touched moving down); "-x" = touched moving +X... */
  normal: "+z" | "+x" | "-x" | "+y" | "-y";
  tool: number;
  tlo: number;
  /** When the touch happened (ms since epoch). */
  at: number;
}

export interface RotarySnapshot {
  /**
   * Machine Z the spindle reads with the active tool's tip on the A axis (so it compares directly
   * with machine positions). Conservative: the highest of what the setup and its work origin say.
   */
  axisZ: number;
  /** Radius of the stock in the chuck (mm). */
  stockRadius: number;
  /** Where axisZ came from, for the reasons text ("G55 work origin", "setup stock"). */
  from: string;
}

export interface ClassifiedPlan {
  steps: StepVerdict[];
  /** Strictest verdict across steps. */
  verdict: Verdict;
}

/** Defaults for the known-surface and A-rotation knobs (used when a stored config lacks them or has a bad value). */
export const TRUST_DEFAULTS = {
  surfaceRadius: 3,
  surfaceClearance: 2,
  probeOvertravel: 3,
  surfaceTtlMs: 30 * 60_000,
  rotaryClearance: 5,
  rotaryMinRadius: 30,
} as const satisfies Partial<SafetyConfig>;
export type TrustKnob = keyof typeof TRUST_DEFAULTS;

export const DEFAULT_SAFETY_CONFIG: SafetyConfig = {
  clearanceZ: -1,
  clearanceTolerance: 0.05,
  // Z1 soft-limit envelope from firmware source (research/probing-wcs.md); machine coords, home ~(-1,-1,-1).
  travel: { min: { x: -206, y: -206, z: -102 }, max: { x: -1, y: -1, z: -1 } },
  confirm: {},
  denylist: ["config-set", "config-default", "config-restore", "dfu", "upgrade", "reset", "M500", "M502", "M498.2", "rm", "mv", "format"],
  positionTolerance: 0.1,
  requireProbeCheck: true,
  useKnownSurfaces: true,
  ...TRUST_DEFAULTS,
};
