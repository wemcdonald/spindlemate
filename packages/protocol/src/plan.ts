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
  | "direction_mismatch"; // a probe goes the other way from what its step says, or up without saying so (blocked)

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

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

export interface SafetyConfig {
  /** Machine-coordinate Z at/above which XY moves are considered safe. Default: top of travel (-1). */
  clearanceZ: number;
  /** Tolerance (mm) when comparing Z to clearanceZ. Default 0.05. */
  clearanceTolerance: number;
  /** Machine travel envelope (machine coords, mm). Predicted positions outside it are blocked. */
  travel: { min: Vec3; max: Vec3 };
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
  /** State string from the machine (Idle, Run, Alarm...). */
  state: string;
  /** Active tool number per the machine (status `T:` field). T9999 = 3D probe, T0 = wired probe. */
  tool: number | undefined;
  /**
   * Probe registration: `registered` = the active tool is a probe tool; `alive` = last M492.3 signal
   * check (undefined = not checked). Undefined = unknown, and probing is blocked (fail closed).
   */
  probe: { registered: boolean; alive: boolean | undefined } | undefined;
}

export interface ClassifiedPlan {
  steps: StepVerdict[];
  /** Strictest verdict across steps. */
  verdict: Verdict;
}

export const DEFAULT_SAFETY_CONFIG: SafetyConfig = {
  clearanceZ: -1,
  clearanceTolerance: 0.05,
  // Z1 soft-limit envelope from firmware source (research/probing-wcs.md); machine coords, home ~(-1,-1,-1).
  travel: { min: { x: -206, y: -206, z: -102 }, max: { x: -1, y: -1, z: -1 } },
  confirm: {},
  denylist: ["config-set", "config-default", "config-restore", "dfu", "upgrade", "reset", "M500", "M502", "M498.2", "rm", "mv", "format"],
  positionTolerance: 0.1,
  requireProbeCheck: true,
};
