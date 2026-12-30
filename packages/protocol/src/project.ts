/**
 * Parts, processes, runs and travelers; machine-state extensions (tool/probe registration,
 * offset change tracking, readout explanation); the AI hardware lock.
 *
 * Design: ~/plans/makera-controller/parts-and-processes.md (Loops doc_1zZfXBpt1T) and
 * ~/plans/makera-controller/ui/ui-design.md (doc_zylr7mpsEE).
 *
 * Vocabulary: Part -> Process -> Ops; Run -> Pieces -> Travelers. A Setup is a fixture plus the
 * WCS slot and datum one or more Ops use.
 */
import type { CaptureSpec, PlanInput } from "./plan.js";
import type { Vec3 } from "makera-z1";
import type { RotaryState } from "./rotary.js";
import type { GcodeTool } from "./cuttingTools.js";

// ---------------------------------------------------------------------------
// Part
// ---------------------------------------------------------------------------

/** Where a Part's repo came from. Controller-owned parts are local git repos under data/parts. */
export type PartOrigin =
  | { kind: "local" }
  | { kind: "git"; url: string; branch: string };

/** `part.yaml` at the repo root. Everything else is discovered by convention. */
export interface PartManifest {
  name: string;
  /** Short slug, also the directory name under data/parts. */
  slug: string;
  material: string | undefined;
  /** Repo-relative path of the brief. Default PART.md. */
  brief: string | undefined;
  /** Repo-relative path of the decisions log. Default decisions.md. */
  decisions: string | undefined;
  /** Repo-relative path of the process definition. Default process.yaml. */
  process: string | undefined;
  /** Repo-relative glob(s) for G-code. Default gcode/**\/*.nc. */
  gcode: string[] | undefined;
  /** Default 3D model of the part, used by setups that don't name their own. */
  model: ModelPlacement | undefined;
}

/** 3D model formats the bed and the Part tab can show. */
export const MODEL_EXT = /\.(stl|obj|glb|gltf|3mf|step|stp)$/i;

/**
 * Where a part's 3D model sits (`part.yaml` `model:` or a setup's `model:`). The model's own
 * origin maps to `transform.translate` after rotating by `rotateDeg` (X, then Y, then Z, about the
 * model origin), in the setup's WCS (`origin: wcs`, the default: model 0,0,0 = the setup's work
 * zero) or in machine coordinates (`origin: machine`). In a rotary setup the model also turns with A.
 */
export interface ModelPlacement {
  /** Repo-relative path: .stl .obj .glb .gltf .3mf .step .stp */
  file: string;
  units: "mm" | "inch";
  transform: { translate: Vec3; rotateDeg: Vec3; origin: "wcs" | "machine" };
}

export interface PartFile {
  path: string;
  size: number;
  kind: "gcode" | "cad" | "doc" | "image" | "other";
  /** MD5 for gcode, so jobs can skip re-upload and travelers can record exactly what ran. */
  md5: string | undefined;
  /** Gcode: the tools its header names, for the inventory check. */
  tools?: GcodeTool[] | undefined;
}

export interface PartSummary {
  id: string;
  slug: string;
  name: string;
  origin: PartOrigin;
  /** HEAD commit of the working copy. */
  head: string | undefined;
  /** Commits available upstream but not pulled yet (git origin only). */
  behind: number;
  /** Local commits not pushed yet. */
  ahead: number;
  updatedAt: number;
}

export interface PartDetail extends PartSummary {
  manifest: PartManifest;
  briefMarkdown: string | undefined;
  decisionsMarkdown: string | undefined;
  files: PartFile[];
  /** Learned facts the controller wrote back (also committed to facts.md). */
  facts: PartFact[];
  processes: ProcessSummary[];
}

export interface PartFact {
  id: string;
  ts: number;
  text: string;
  /** e.g. "tool:T2", "fixture:rotary", "feature:stem_d" */
  tags: string[];
  source: "copilot" | "ui" | "mcp" | "run";
}

/** Result of `git fetch` + diff summary, shown before pulling. */
export interface PartUpdates {
  partId: string;
  commits: { sha: string; subject: string; author: string; ts: number }[];
  changedFiles: { path: string; change: "added" | "modified" | "deleted" }[];
  /** Ops in active runs whose files would change if pulled. */
  affectsOps: { runId: string; opId: string; path: string }[];
}

// ---------------------------------------------------------------------------
// Fixtures and setups
// ---------------------------------------------------------------------------

export interface Fixture {
  id: string;
  name: string;
  notes: string | undefined;
  /** Known reference point in machine coords (e.g. fixture centre), if measured. */
  reference: Vec3 | undefined;
}

export type WcsSlot = "G54" | "G55" | "G56" | "G57" | "G58" | "G59";

export interface Setup {
  id: string;
  name: string;
  fixtureId: string | undefined;
  /** Each setup owns a WCS slot so setups can't clobber each other's zero. */
  wcs: WcsSlot;
  /** Stock as measured (not as CAM assumed). */
  stock: StockModel | undefined;
  /** Machine Z for safe XY moves in this setup (overrides the global clearance). */
  clearanceZ: number | undefined;
  /** 3D model of the part as it sits in this setup (else the part's default model). */
  model: ModelPlacement | undefined;
}

export type StockModel =
  | { kind: "box"; min: Vec3; max: Vec3 }
  | { kind: "cylinder"; axis: "x" | "y" | "a"; diameter: number; length: number; origin: Vec3 };

// ---------------------------------------------------------------------------
// Process and ops
// ---------------------------------------------------------------------------

export interface ProcessSummary {
  id: string;
  name: string;
  version: number;
  ops: number;
}

/** A named value produced by an op and usable by later ops (stored per piece, never in WCS slots). */
export interface ValueRef {
  op: string;
  name: string;
}

/** Simple, sandboxed arithmetic over named values: + - * / sqrt abs min max avg, parentheses. */
export type Expr = string;

export interface Gate {
  /** Human-readable, e.g. "runout ≤ 0.05 mm". */
  label: string;
  /** Expression evaluated over this piece's values, must be truthy. */
  expr: Expr;
}

/** What must be true before the op starts. Checked live; Start stays disabled with reasons. */
export type Requirement =
  | { kind: "idle" }
  | { kind: "homed" }
  | { kind: "tool"; tool: number }
  /** Active tool is the probe (T9999 3D / T0 wired) AND the probe signal check passes. */
  | { kind: "probe_registered"; probe: "3d" | "wired" }
  | { kind: "wcs_active"; wcs: WcsSlot }
  | { kind: "preflight_passed" }
  | { kind: "op_passed"; op: string };

export interface ExpectedFeature {
  name: string;
  /** What to measure and where, in plain words: "stem Ø, 13–16 mm from the free end". */
  where: string;
  nominal: number;
  tolMinus: number;
  tolPlus: number;
  unit: "mm" | "deg";
}

export type OpKind = "cut" | "probe" | "manual" | "measure" | "adjust" | "align" | "check";

/** A value a cut's G-code file leaves in a work origin slot (probe files do this), read back when the file ends. */
export interface StoredValue {
  /** what it measures, in plain words: "Crown height at X55, A0°" */
  label: string;
  /** where the file puts it: a work origin and axis, "G59.Z" or "G59.1.Z" */
  from: string;
}

/** "G59.1.Z" → { slot: "G59.1", axis: "Z" }: the axis is after the last dot. Undefined if malformed. */
export function storedSlot(from: string): { slot: string; axis: "X" | "Y" | "Z" | "A" | "B" } | undefined {
  const m = /^(G5[4-9](?:\.[1-3])?)\.([XYZAB])$/i.exec(from.trim());
  return m ? { slot: m[1]!.toUpperCase(), axis: m[2]!.toUpperCase() as "X" | "Y" | "Z" | "A" | "B" } : undefined;
}

interface OpBase {
  id: string;
  /**
   * The step's number, by where it is: "A1", "A2", "B1" (setup letter, count in that setup), or
   * "Step 1" when there is one setup. Worked out by `withStepLabels`, never saved.
   */
  label: string;
  /** The `label:` the Part's file gives the step, when it has one (older notes may use it). Kept in the file, not shown. */
  savedLabel?: string | undefined;
  title: string;
  kind: OpKind;
  setupId: string | undefined;
  requires: Requirement[];
  passIf: Gate[];
  notes: string | undefined;
  /** Human names for the values this step produces, by key: { top_z: "Bar top Z" }. Shown first; the key is the detail. */
  labels?: Record<string, string> | undefined;
  /**
   * Will sets the step's setup's work origin on these axes during this step (by eye, a jog, a probe).
   * The Now bar offers buttons that write that origin (not whichever is active) and shows which axes are set.
   */
  setsOrigin?: OriginAxis[] | undefined;
}

export type OriginAxis = "x" | "y" | "z";

/** A step that sets its setup's work origin: which one, and which axes have been set since the step began. */
export interface OriginNeed {
  wcs: WcsSlot;
  setupName: string;
  axes: OriginAxis[];
  set: OriginAxis[];
}

/** Run a G-code file (from the Part repo), after preflight. A human starts it. */
export interface CutOp extends OpBase {
  kind: "cut";
  file: string;
  /** Optional line range (segment) inside the file. */
  segment: { from: number; to: number } | undefined;
  /** Features that should hold after this op (prompted in the following measure op). */
  expect: ExpectedFeature[];
  /** Values the file stores in work origin slots, by key; read with `$#` when the file ends. */
  stores?: Record<string, StoredValue> | undefined;
}

/** A probing plan (classifier-gated), producing named captures. */
export interface ProbeOp extends OpBase {
  kind: "probe";
  /** Built-in routine name, or an inline plan. */
  routine: string | undefined;
  params: Record<string, number | string> | undefined;
  plan: PlanInput | undefined;
  /** Named outputs, e.g. { axis_z: "...", runout: "..." } computed from captures. */
  outputs: Record<string, Expr>;
}

/** Checklist the human ticks off (move part, change fixture, clean chips). */
export interface ManualOp extends OpBase {
  kind: "manual";
  checklist: string[];
}

/** Human enters measurements (calipers, micrometer). */
export interface MeasureOp extends OpBase {
  kind: "measure";
  features: ExpectedFeature[];
}

/** Compute offset/allowance changes from values; shown as a diff, applied after approval. */
export interface AdjustOp extends OpBase {
  kind: "adjust";
  changes: { target: string; expr: Expr; label: string }[];
}

/**
 * Iterative human alignment loop: measure -> tell the human what to adjust (direction + amount)
 * -> human adjusts -> re-measure, until the gate passes or the human stops.
 * Example: chucking a bar straight (tap-in loop), squaring a vise.
 */
export interface AlignOp extends OpBase {
  kind: "align";
  /** Probe pattern run each round. */
  measure: { routine: string | undefined; params: Record<string, number | string> | undefined; plan: PlanInput | undefined };
  /** Error magnitude (and optional angle) from the round's captures. */
  error: { magnitude: Expr; angleDeg: Expr | undefined; unit: "mm" | "deg" };
  /** Plain-English instruction template: "Tap the {angle}° side by about {amount} mm". */
  instruction: string;
  /** Optional move to present the high side (e.g. G0 A{angle}) before instructing. */
  present: string | undefined;
  maxRounds: number;
}

/** Yes/no check by camera + AI, or by the human. */
export interface CheckOp extends OpBase {
  kind: "check";
  question: string;
  method: "camera" | "human";
}

export type Op = CutOp | ProbeOp | ManualOp | MeasureOp | AdjustOp | AlignOp | CheckOp;

export interface Process {
  id: string;
  partId: string | undefined;
  name: string;
  version: number;
  setups: Setup[];
  ops: Op[];
}

/** 0 → "A", 1 → "B", … (after "Z": "S27"). */
export function setupLetter(index: number): string {
  return index < 26 ? String.fromCharCode(65 + index) : `S${index + 1}.`;
}

/**
 * Number the steps by where they are, the one name every screen, notification and copilot tool
 * uses. Several setups: the setup's letter and the count inside it (A1, A2, B1); the count goes on
 * if a setup comes back later. One setup: "Step 1", "Step 2". A step in no setup, among several:
 * "Bench 1". The ids (op10) stay as they are: expressions and run records use those.
 */
export function withStepLabels<P extends { setups: readonly { id: string }[]; ops: readonly { setupId: string | undefined; label: string }[] }>(p: P): P {
  const several = p.setups.length > 1;
  const letters = new Map(p.setups.map((s, i) => [s.id, setupLetter(i)] as const));
  const counts = new Map<string, number>();
  let changed = false;
  const ops = p.ops.map((op, i) => {
    let label = `Step ${i + 1}`;
    if (several) {
      const group = (op.setupId !== undefined && letters.get(op.setupId)) || "Bench ";
      const n = (counts.get(group) ?? 0) + 1;
      counts.set(group, n);
      label = `${group}${n}`;
    }
    if (op.label === label) return op;
    changed = true;
    return { ...op, label };
  });
  return changed ? { ...p, ops } : p;
}

/** The label where the column already says "step": "A3" as it is, "Step 3" and "Bench 3" as "3". */
export const shortStepLabel = (label: string): string => label.replace(/^(?:Step|Bench) /, "");

/** The label inside a sentence: "step 3", "A3". */
export const stepInText = (label: string): string => label.replace(/^(Step|Bench) /, (_m, w: string) => `${w.toLowerCase()} `);

// ---------------------------------------------------------------------------
// Run, piece, traveler
// ---------------------------------------------------------------------------

/**
 * Which step the run suggests next. piece_major: one piece through every step, then the next piece.
 * op_major: each step on every piece, then the next step. setup_major: every piece through one
 * setup's steps, then every piece through the next setup (one fixture change per setup).
 */
export type RunOrder = "piece_major" | "op_major" | "setup_major";

export type OpStatus = "pending" | "blocked" | "ready" | "running" | "awaiting_human" | "passed" | "failed" | "skipped" | "overridden";

export interface OpRecord {
  opId: string;
  status: OpStatus;
  startedAt: number | undefined;
  finishedAt: number | undefined;
  /** Named values produced (captures, measurements, computed outputs). */
  values: Record<string, number>;
  /** Measurements entered vs expected. */
  measurements: { feature: string; value: number; nominal: number; tolMinus: number; tolPlus: number; ok: boolean }[];
  /** Align rounds: error trend. */
  rounds: { ts: number; magnitude: number; angleDeg: number | undefined; instruction: string }[];
  /** Offset changes applied by this op (journal ids). */
  offsetChanges: string[];
  planIds: string[];
  /** File actually run (path + md5 + part commit) for cut ops. */
  ran: { path: string; md5: string; commit: string | undefined } | undefined;
  gateResults: { label: string; ok: boolean; detail: string }[];
  /** Why it was overridden / failed. */
  note: string | undefined;
}

export interface Traveler {
  pieceNo: number;
  label: string | undefined;
  status: "pending" | "in_progress" | "done" | "scrapped";
  ops: OpRecord[];
  notes: string[];
  /**
   * Origins Will chose to cut on although they weren't set on this piece, by setup id: which axes and
   * when each was last set. The same warning isn't asked again on this piece until that changes.
   */
  keptOrigins?: Record<string, string> | undefined;
}

export type RunStatus = "draft" | "active" | "paused" | "done" | "aborted";

export interface Run {
  id: string;
  partId: string | undefined;
  processId: string;
  processVersion: number;
  name: string;
  quantity: number;
  order: RunOrder;
  status: RunStatus;
  /** The piece/op the run is on (undefined when done/draft). Any step can be chosen; the order picks the next one after it. */
  cursor: { piece: number; opId: string } | undefined;
  /** A short run's steps (from "Run" in Steps): pieces hold only these; other values reuse the last ones recorded. */
  scope?: string[] | undefined;
  /** Keep the suggested next step inside one setup and/or some pieces ("Run setup"); cleared once they're done. */
  focus?: { setupId: string | undefined; pieces: number[] | undefined } | undefined;
  pieces: Traveler[];
  createdAt: number;
  updatedAt: number;
  /** Per-op median duration so far, ms (for ETA). */
  opDurations: Record<string, number>;
  /** The run last moved to a newer process version: from which, and when ("Updated to v4"). */
  followed?: { from: number; at: number } | undefined;
}

/** What the UI's attention strip / process bar should ask right now. */
export type HumanRequest =
  /**
   * blockedBy: why it can't start. warnings: what to check first (Start asks to confirm them).
   * note: what happens right after Start that needs Will ("The machine stops first and asks for T1").
   * suctionOff: the setup is on the vacuum bed and the suction is off (one of the warnings; offer to turn it on).
   */
  | { kind: "start_op"; runId: string; piece: number; opId: string; title: string; blockedBy: string[]; warnings: string[]; note?: string | undefined; suctionOff?: boolean | undefined }
  | { kind: "checklist"; runId: string; piece: number; opId: string; items: string[]; origin?: OriginNeed | undefined }
  | { kind: "measure"; runId: string; piece: number; opId: string; features: ExpectedFeature[] }
  | { kind: "approve_adjust"; runId: string; piece: number; opId: string; diff: OffsetDiff[] }
  | { kind: "align"; runId: string; piece: number; opId: string; round: number; magnitude: number; angleDeg: number | undefined; instruction: string; trend: number[] }
  | { kind: "check"; runId: string; piece: number; opId: string; question: string }
  | { kind: "gate_failed"; runId: string; piece: number; opId: string; failures: string[] }
  /** The copilot says a step was done (or should be skipped) outside the run; Will confirms. */
  | { kind: "mark_op"; runId: string; piece: number; opId: string; title: string; status: "passed" | "skipped"; reason: string };

// ---------------------------------------------------------------------------
// Machine-state extensions
// ---------------------------------------------------------------------------

export interface ToolState {
  /** Active tool number per firmware (T9999 = 3D probe, T0 = wired probe on Z1). */
  tool: number | undefined;
  tlo: number | undefined;
  toolMz: number | undefined;
  refMz: number | undefined;
  /** Which tool REFMZ was last based on, if known. */
  refMzTool: number | undefined;
  readAt: number | undefined;
}

export interface ProbeState {
  /** Active tool is a probe tool. */
  registered: boolean;
  which: "3d" | "wired" | undefined;
  /** Last signal check (M492.3) result; undefined if never checked. */
  alive: boolean | undefined;
  checkedAt: number | undefined;
  message: string | undefined;
}

export interface OffsetDiff {
  /** "G54.Z", "TLO", "REFMZ", ... */
  target: string;
  before: number | undefined;
  after: number | undefined;
}

export interface OffsetChange {
  id: string;
  ts: number;
  diffs: OffsetDiff[];
  /** What caused it: a command line, plan step, op, or nothing we know of. */
  cause:
    | { kind: "command"; line: string; source: string }
    | { kind: "plan"; planId: string; step: number }
    | { kind: "op"; runId: string; piece: number; opId: string }
    | { kind: "unexplained" };
  /** Can be restored with a G10 L20 P0 / tool relabel. */
  undoable: boolean;
}

export interface ReadoutExplanation {
  axis: "x" | "y" | "z" | "a";
  work: number;
  machine: number;
  wcs: { name: string; value: number };
  tlo: number;
  /** "work = machine − wcs − tlo" with numbers filled in. */
  equation: string;
  lastChanges: OffsetChange[];
}

// ---------------------------------------------------------------------------
// AI hardware lock
// ---------------------------------------------------------------------------

/** Exactly one AI agent may propose/run plans at a time. Humans are never locked out. */
export interface AiLock {
  holder:
    | { kind: "part_agent"; partId: string; name: string }
    | { kind: "controller_agent" }
    | { kind: "mcp"; tokenId: string; name: string }
    | undefined;
  since: number | undefined;
  /** Released after this much idle time (ms). */
  idleTimeoutMs: number;
}

// ---------------------------------------------------------------------------
// WebSocket messages (appended to ServerMessage / ClientMessage in api.ts)
// ---------------------------------------------------------------------------

export type ProjectServerMessage =
  | { type: "parts"; parts: PartSummary[] }
  | { type: "part"; part: PartDetail }
  | { type: "partUpdates"; updates: PartUpdates }
  | { type: "openPart"; partId: string | undefined }
  | { type: "run"; run: Run }
  | { type: "runs"; runs: Run[] }
  /** Answer to opCheck: why the step can't start, and what to check before starting it. */
  | { type: "opCheck"; runId: string; piece: number; opId: string; blockedBy: string[]; warnings: string[] }
  | { type: "process"; process: Process }
  | { type: "humanRequests"; requests: HumanRequest[] }
  | { type: "toolState"; tool: ToolState; probe: ProbeState }
  | { type: "rotary"; rotary: RotaryState }
  | { type: "offsetChange"; change: OffsetChange }
  /** Work origins whose Z zero predates a tool-setter reference move: origin -> mm (see zRebasedText). On connect and after every offset change. */
  | { type: "zRebased"; origins: Record<string, number> }
  | { type: "aiLock"; lock: AiLock };

export type ProjectClientMessage =
  | { type: "partsList" }
  | { type: "partOpen"; partId: string | undefined }
  | { type: "partCreate"; name: string }
  | { type: "partImport"; url: string; branch: string | undefined }
  | { type: "partFetch"; partId: string }
  | { type: "partPull"; partId: string }
  | { type: "partPush"; partId: string }
  | { type: "partFact"; partId: string; text: string; tags: string[] }
  | { type: "processSave"; process: Process }
  /** `startAt`: begin at this step, marking the earlier ones done (or skipped) on the first piece ("jump in at step 5"). */
  | { type: "runCreate"; processId: string; quantity: number; order: RunOrder; name: string | undefined; scope?: string[] | undefined; start?: boolean | undefined; startAt?: { opId: string; earlier: "passed" | "skipped" } | undefined }
  /** Suggested next steps stay in this setup / these pieces until they're done ("Run setup"). */
  | { type: "runFocus"; runId: string; setupId: string | undefined; pieces: number[] | undefined }
  /** What starting this step now assumes: the server answers with an opCheck message. */
  | { type: "opCheck"; runId: string; piece: number; opId: string }
  /** Move the run to this step (any step, in or out of order). `acknowledge`: Will has seen the warnings. */
  | { type: "opGoto"; runId: string; piece: number; opId: string; acknowledge?: boolean | undefined }
  | { type: "runStart"; runId: string }
  | { type: "runPause"; runId: string }
  | { type: "runAbort"; runId: string }
  /** Start a machine step; a step that isn't the current one is moved to first. `acknowledge`: Will has seen the warnings. */
  | { type: "opStart"; runId: string; piece: number; opId: string; acknowledge?: boolean | undefined }
  | { type: "opChecklistDone"; runId: string; piece: number; opId: string }
  | { type: "opMeasure"; runId: string; piece: number; opId: string; values: Record<string, number> }
  | { type: "opApproveAdjust"; runId: string; piece: number; opId: string }
  | { type: "opAlignContinue"; runId: string; piece: number; opId: string }
  | { type: "opAlignDone"; runId: string; piece: number; opId: string }
  | { type: "opCheckAnswer"; runId: string; piece: number; opId: string; ok: boolean }
  | { type: "opOverride"; runId: string; piece: number; opId: string; reason: string }
  | { type: "opRetry"; runId: string; piece: number; opId: string }
  /** Will marks a step done or skipped by hand (`note`: what was done, optional). */
  | { type: "opMark"; runId: string; piece: number; opId: string; status: "passed" | "skipped"; note: string | undefined }
  /** Start here: mark every unfinished earlier step on this piece done (or skipped), then move the run to this step. */
  | { type: "opStartFrom"; runId: string; piece: number; opId: string; earlier: "passed" | "skipped" }
  /** Redo from here: reset this step and every later one on this piece, then move the run to it (reopens a finished run). */
  | { type: "opRedoFrom"; runId: string; piece: number; opId: string }
  /** Set aside: pause every active run and drop the copilot's waiting run requests. Never moves or stops the machine. */
  | { type: "runSetAside" }
  /** Bring a finished or ended run back (paused), to redo or carry on with it. */
  | { type: "runReopen"; runId: string }
  /** Answer a copilot's mark_op request. */
  | { type: "opMarkAnswer"; runId: string; piece: number; opId: string; ok: boolean }
  | { type: "pieceScrap"; runId: string; piece: number; reason: string }
  /** Move a run's remaining pieces to a newer process version (undefined = latest). */
  | { type: "runAdoptProcess"; runId: string; version: number | undefined }
  | { type: "offsetUndo"; changeId: string }
  | { type: "explainReadout"; axis: "x" | "y" | "z" | "a" }
  | { type: "probeCheck" }
  | { type: "probeRegister"; probe: "3d" | "wired" }
  | { type: "aiLockRelease" }
  | { type: "aiLockTake"; holder: "controller_agent" | "part_agent" };

export type { CaptureSpec };

/** "crown_x55_a0" -> "Crown x55 a0": the fallback name for a value nobody labelled. */
export function keyToLabel(key: string): string {
  const t = key.replace(/[_-]+/g, " ").trim();
  return t ? t.charAt(0).toUpperCase() + t.slice(1) : key;
}

/** The human name of a value an op produces: its label, a stored value's label, a feature's description, or the key. */
export function valueLabel(op: Op | undefined, key: string): string {
  if (!op) return keyToLabel(key);
  const l = op.labels?.[key];
  if (l) return l;
  if (op.kind === "cut") {
    const st = op.stores?.[key];
    if (st) return st.label;
  }
  if (op.kind === "measure") {
    const f = op.features.find((x) => x.name === key);
    if (f && f.where !== f.name) return f.where;
  }
  if (op.kind === "adjust") {
    const c = op.changes.find((x) => x.target === key);
    if (c && c.label !== c.target) return c.label;
  }
  return keyToLabel(key);
}

/** Keys of the values an op produces that have no human label (copilot edits must label them). */
export function unlabelledValues(op: Op): string[] {
  const keys: string[] = [];
  if (op.kind === "probe") keys.push(...Object.keys(op.outputs));
  const has = (k: string) => op.labels?.[k] !== undefined && op.labels[k] !== "";
  return keys.filter((k) => !has(k));
}
