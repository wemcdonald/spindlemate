/**
 * Run engine: makes N pieces of a Process, op by op, keeping a Traveler per piece.
 *
 * - Ops arrive at the cursor; human ops (manual, measure, check, adjust) ask straight away,
 *   machine ops (cut, probe, align) ask for Start and stay blocked while requirements fail.
 * - cut: preflight, then a human Start, then the WCS select + upload + play through JobService.
 *   The file is read at the process version's commit, and path + md5 + commit are recorded.
 * - probe / align: plans through PlanService (classifier-gated). Captures become values; outputs,
 *   gates and align error terms are expressions (expr.ts) over this piece's values.
 * - adjust: computed offset diff -> human approves -> select WCS -> `G10 L20 P0` from the fresh
 *   work position (never L2) -> applied and journalled.
 * - Gates decide passed/failed; a failure asks for retry, override (with a reason) or scrap.
 * - Every op event goes to the journal tagged {runId, piece, opId}; runs persist in SQLite.
 *
 * The engine never starts a cut on its own and never lets an AI start one.
 */
import { EventEmitter } from "node:events";
import { createHash, randomUUID } from "node:crypto";
import { basename } from "node:path";
import { z } from "zod";
import { entryPlungeText, entryPlunges } from "@spindlemate/gcode";
import type {
  AdjustOp,
  AlignOp,
  CapturedValue,
  ConnectionState,
  CutOp,
  HumanRequest,
  JobState,
  LibraryFile,
  MachineStatus,
  OffsetChange,
  OffsetDiff,
  Offsets,
  Op,
  OriginAxis,
  OriginNeed,
  OpRecord,
  PlanInput,
  Plan,
  PlanSource,
  ProbeState,
  Process,
  Requirement,
  Run,
  RunOrder,
  Setup,
  StepInput,
  ToolState,
  Traveler,
  Vec3,
  WcsSlot,
} from "@spindlemate/protocol";
import type { SubmitOptions } from "../plans.js";
import type { Store } from "../store.js";
import { buildRoutine, type RoutineParams } from "../routines.js";
import { ROUTINE_IDS, ROUTINE_SCHEMAS, isRoutine } from "./routineParams.js";
import { sanitizeName } from "../library.js";
import { evaluate, ExprError, fillTemplate, fmtNum, refsOf, scopeOf, templateExprs, type Scope } from "./expr.js";
import { storedSlot, valueLabel, workOriginName, zRebasedText, type AccessoryState } from "@spindlemate/protocol";
import { opWritesWcs, type ProcessVersions } from "./process.js";
import { OriginLog } from "./originLog.js";
import { firstToolChange, toolWords } from "../toolChange.js";
import type { ActiveFileUse } from "./parts.js";
import { OpenTopics, type NoticeEvents, type NoticeLevel } from "../notices.js";

/** A run's toasts (a failed step, a check before starting one) share one topic. */
export const runTopic = (id: string) => `run:${id}`;

/** Where a run stands: its status, the step at the cursor and that step's status. */
function stepSignature(run: Run): string {
  const c = run.cursor;
  const rec = c ? run.pieces.find((t) => t.pieceNo === c.piece)?.ops.find((r) => r.opId === c.opId) : undefined;
  return `${run.status}|${c ? `${c.piece}:${c.opId}` : "-"}|${rec?.status ?? "-"}`;
}

// ---------------------------------------------------------------------------
// Dependencies
// ---------------------------------------------------------------------------

/** Tool + probe registration. Provided by machineState.ts (other agent); stubbed until then. */
export interface MachineStateView {
  tool: ToolState | undefined;
  probe: ProbeState | undefined;
}

export interface EngineMachine {
  readonly connection: ConnectionState;
  readonly lastStatus: MachineStatus | undefined;
  readonly homed: boolean | undefined;
}

export interface EnginePlans {
  submit(input: PlanInput, source: PlanSource, opts?: SubmitOptions): Promise<Plan>;
  get(id: string): Plan | undefined;
  readonly active: Plan | undefined;
  on(event: "plan", fn: (p: Plan) => void): unknown;
}

export interface EngineJobs {
  readonly state: JobState;
  runLibraryFile(id: string, source: "ui"): Promise<void>;
  on(event: "job", fn: (j: JobState) => void): unknown;
}

export interface EngineLibrary {
  list(): LibraryFile[];
  add(name: string, bytes: Uint8Array): LibraryFile;
}

export interface EngineParts {
  readAt(partId: string, commit: string, path: string): Promise<Buffer>;
}

export interface PreflightResult {
  passed: boolean;
  warnings: string[];
  errors: string[];
}

export type Preflight = (input: { op: CutOp; setup: Setup | undefined; path: string; text: string }) => Promise<PreflightResult>;

/** Who asked for an action. Cuts are only ever started by "ui" (a person). */
export type Actor = "ui" | "copilot" | "mcp";

export interface RunEngineDeps {
  store: Store;
  processes: ProcessVersions;
  parts: EngineParts;
  plans: EnginePlans;
  jobs: EngineJobs;
  library: EngineLibrary;
  machine: EngineMachine;
  machineState: () => MachineStateView | undefined;
  readWcs: (wcs: WcsSlot) => Promise<Vec3 | undefined>;
  /** mm the tool setter's reference moved since the WCS's Z was set (undefined = unknown). */
  wcsZShift?: (wcs: WcsSlot) => number | undefined;
  /** All offsets (`$#`): a cut's stored values are read from them when its file ends. */
  readOffsets?: () => Promise<Offsets>;
  preflight?: Preflight;
  /** Subscribe to machine status ticks (live requirement checks). */
  onStatus?: (fn: () => void) => void;
  /** Suction and the other helpers as last reported, and a way to ask the machine for them now (the suction isn't in the status line). */
  accessories?: { state(): AccessoryState; ask(): Promise<void> };
  /** Min interval between live request refreshes. Default 250 ms. */
  refreshMs?: number;
  /** Agents mark steps themselves (Settings → Features); false or missing: they ask in the Now bar. */
  aiMarksSteps?: () => boolean;
}

export interface RunEngineEvents extends NoticeEvents {
  run: [Run];
  requests: [HumanRequest[]];
  /** A cut file was added to the G-code library. */
  library: [];
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const FINISHED = new Set<OpRecord["status"]>(["passed", "skipped", "overridden"]);
const PLAN_FINAL = new Set<Plan["status"]>(["done", "failed", "aborted", "declined", "rejected"]);
const MACHINE_OPS = new Set<Op["kind"]>(["cut", "probe", "align"]);

type Purpose = "probe" | "align" | "present" | "cut_wcs" | "adjust_wcs" | "adjust" | "adhoc_wcs" | "adhoc";

interface Ctx {
  run: Run;
  proc: Process;
  op: Op;
  trav: Traveler;
  rec: OpRecord;
  setup: Setup | undefined;
  key: string;
}

interface OffsetEdit {
  wcs: WcsSlot;
  axis: "x" | "y" | "z";
  delta: number;
  label: string;
}

interface PreparedAdjust {
  diff: OffsetDiff[];
  offsets: OffsetEdit[];
  /** Named (non-offset) values the adjustment sets. */
  values: Record<string, number>;
  source: Actor | "op";
  reason: string | undefined;
}

export interface AdjustmentInput {
  target: string;
  /** Change to apply (offset targets: added to the offset; `set:` targets: the new value). */
  delta: number;
  label: string | undefined;
}

const keyOf = (runId: string, piece: number, opId: string) => `${runId}|${piece}|${opId}`;

interface PlanWatch {
  runId: string;
  piece: number;
  opId: string;
  purpose: Purpose;
  by: Actor;
}
interface JobWatch {
  runId: string;
  piece: number;
  opId: string;
  started: boolean;
}
/** The engine's in-flight state, kept in server_state so running steps survive a restart. */
interface Inflight {
  planWatch: [string, PlanWatch][];
  jobWatch: JobWatch | undefined;
  adjusts: [string, PreparedAdjust][];
  adhoc: [string, PreparedAdjust][];
  startedBy: [string, Actor][];
}
const INFLIGHT = "runs.inflight";
const JOB_ACTIVE: ReadonlySet<JobState["phase"]> = new Set(["uploading", "starting", "running", "paused", "toolchange"]);

/** A Map that reports every change (set, delete, clear). */
class SavedMap<K, V> extends Map<K, V> {
  constructor(private readonly changed: () => void) {
    super();
  }
  override set(k: K, v: V): this {
    super.set(k, v);
    this.changed?.();
    return this;
  }
  override delete(k: K): boolean {
    const had = super.delete(k);
    if (had) this.changed?.();
    return had;
  }
  override clear(): void {
    super.clear();
    this.changed?.();
  }
}

function freshRecord(opId: string): OpRecord {
  return { opId, status: "pending", startedAt: undefined, finishedAt: undefined, values: {}, measurements: [], rounds: [], offsetChanges: [], planIds: [], ran: undefined, gateResults: [], note: undefined };
}

export function flattenCaptures(results: Record<string, CapturedValue>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [name, cv] of Object.entries(results)) {
    const v = cv.value;
    if (typeof v === "number") out[name] = v;
    else for (const [k, x] of Object.entries(v)) if (typeof x === "number") out[`${name}_${k}`] = x;
  }
  return out;
}

function median(xs: number[]): number | undefined {
  if (!xs.length) return undefined;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

const norm360 = (a: number) => ((a % 360) + 360) % 360;

/** Which axes of `slot` a step sets: its setsOrigin, a probe routine's zero (Z, or X Y for a corner or centre), an adjust's targets. */
function originAxesOf(op: Op, slot: WcsSlot): OriginAxis[] {
  const out = new Set<OriginAxis>(op.setsOrigin ?? []);
  if (op.kind === "probe" && op.routine) {
    if (op.routine === "probeZ" || op.routine === "stockLength") out.add("z");
    if (op.routine === "cornerXY" || op.routine === "centerXY") (["x", "y"] as const).forEach((a) => out.add(a));
  }
  if (op.kind === "adjust")
    for (const ch of op.changes) {
      const m = /^(?:set:)?(G5[4-9]|wcs)\.([XYZ])$/i.exec(ch.target.trim());
      if (m && (m[1]!.toLowerCase() === "wcs" || m[1]!.toUpperCase() === slot)) out.add(m[2]!.toLowerCase() as OriginAxis);
    }
  return [...out];
}

/** Stub preflight: passes, warns about WCS mismatches, G10 L2, and Z lowered before the file moves over the work. */
export const stubPreflight: Preflight = async ({ text, setup }) => {
  const code = text.replace(/\([^)\n]*\)/g, "").replace(/;[^\n]*/g, "");
  const warnings: string[] = [];
  const used = [...new Set(code.match(/\bG5[4-9](?![.\d])/gi)?.map((w) => w.toUpperCase()) ?? [])];
  if (setup && used.some((w) => w !== setup.wcs)) warnings.push(`File selects ${used.join(", ")}, but this setup's zero is in ${setup.wcs}`);
  if (/G10\s*L2(?!\d)/i.test(code)) warnings.push("File contains G10 L2 (absolute offset write; it has reset TLO before)");
  const plunge = entryPlunges(text)[0];
  if (plunge) warnings.push(`${entryPlungeText(plunge)}. Fix the file to move X Y (or lift with G53 G0 Z-1) before lowering Z.`);
  // TODO(preflight): lint (M7 after tool change, M6 for the current tool), first-cut depth vs measured stock,
  // rapids below stock, soft-limit endpoints incl. the end-of-file clearance move, time estimate.
  return { passed: true, warnings, errors: [] };
};


/** Build a built-in routine's plan from op params (string params are expressions or words). */
export function routinePlan(name: string, params: Record<string, number | string>, scope: Scope, setup: Setup | undefined): PlanInput {
  if (!isRoutine(name)) throw new Error(`Unknown routine "${name}" (known: ${ROUTINE_IDS.join(", ")})`);
  const schema = ROUTINE_SCHEMAS[name];
  const vals: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(params)) {
    if (typeof v === "number") vals[k] = v;
    else if (k === "angles") vals[k] = v.split(/[\s,]+/).filter(Boolean).map(Number);
    else {
      try {
        vals[k] = evaluate(v, scope);
      } catch (e) {
        if (e instanceof ExprError && /Unknown value [A-Za-z_][\w]*$/.test(e.message) && !v.includes(".")) vals[k] = v; // a word like "G55"
        else throw new Error(`Routine ${name} param ${k}: ${(e as Error).message}`);
      }
    }
  }
  if (vals["clearanceZ"] === undefined && setup?.clearanceZ !== undefined) vals["clearanceZ"] = setup.clearanceZ;
  // zeroWcs: a slot name ("G55", any case), or "wcs" for this setup's own slot (as the process check reads it)
  const zero = vals["zeroWcs"];
  if (typeof zero === "string") {
    if (zero.toLowerCase() === "wcs") {
      if (!setup) throw new Error(`Routine ${name}: zeroWcs "wcs" means this step's setup's WCS, but the step has no setup`);
      vals["zeroWcs"] = setup.wcs;
    } else vals["zeroWcs"] = zero.toUpperCase();
  }
  const parsed = schema.safeParse(vals);
  if (!parsed.success) throw new Error(`Routine ${name}: ${z.prettifyError(parsed.error)}`);
  const opts = Object.fromEntries(Object.entries(parsed.data).filter(([, v]) => v !== undefined));
  return buildRoutine({ routine: name, opts } as unknown as RoutineParams);
}

/** Fill `{expr}` placeholders in an inline plan's G-code and descriptions. */
export function fillPlan(p: PlanInput, scope: Scope): PlanInput {
  const fill = (s: string) => (s.includes("{") ? fillTemplate(s, scope) : s);
  return { title: p.title, summary: fill(p.summary), steps: p.steps.map((s) => ({ ...s, description: fill(s.description), gcode: s.gcode.map(fill) })) };
}

/** Sum of per-op medians over what is left (undefined until at least one op has a duration). */
export function runEta(run: Run, process: Process | undefined): number | undefined {
  if (!process || Object.keys(run.opDurations).length === 0) return undefined;
  let ms = 0;
  for (const t of run.pieces) {
    if (t.status === "scrapped") continue;
    for (const r of t.ops) if (!FINISHED.has(r.status)) ms += run.opDurations[r.opId] ?? 0;
  }
  return ms;
}

// ---------------------------------------------------------------------------
// Engine
// ---------------------------------------------------------------------------

export class RunEngine extends EventEmitter<RunEngineEvents> {
  private runs = new Map<string, Run>();
  private topics = new OpenTopics((t) => this.emit("resolved", t));
  /** Each run's place (status, current step and its status) at the last change: see touch. */
  private stepSigs = new Map<string, string>();
  /** What running steps wait on (plans, the job, prepared adjustments): saved on every change so a restart picks them up. */
  private planWatch = new SavedMap<string, PlanWatch>(() => this.saveInflight());
  private watchedJob: JobWatch | undefined;
  private get jobWatch(): JobWatch | undefined {
    return this.watchedJob;
  }
  private set jobWatch(w: JobWatch | undefined) {
    this.watchedJob = w;
    this.saveInflight();
  }
  /** The watched job came from before a restart: the next job event or idle status says what became of it. */
  private jobUnseen = false;
  private restoring = true;
  private preflights = new Map<string, PreflightResult & { path: string }>();
  private adjusts = new SavedMap<string, PreparedAdjust>(() => this.saveInflight());
  private adhoc = new SavedMap<string, PreparedAdjust>(() => this.saveInflight());
  /** Copilot's "this step was done / skip it" notes, waiting for Will (mark_op requests). */
  private marks = new Map<string, { status: "passed" | "skipped"; reason: string; by: Actor }>();
  private startedBy = new SavedMap<string, Actor>(() => this.saveInflight());
  /** Runs to move to their process's latest version once their running step ends. */
  private followPending = new Set<string>();
  /** The setup of the last machine step started (for "is that setup mounted?"). In memory only. */
  private lastMachineSetup: { processId: string; setupId: string; name: string } | undefined;
  /** Cuts whose setup's work origin read 0 when last checked: the warning text, by op key. */
  private originUnset = new Map<string, string>();
  /** The tool a cut's file asks for before it cuts (undefined: it doesn't), by process version and step. */
  private fileTools = new Map<string, number | undefined>();
  /** Will started a vacuum bed step with the suction reading off (a pump on its own switch): don't ask again until an alarm, or the suction is seen on. */
  private suctionOk = false;
  private lastState: MachineStatus["state"] | undefined;
  private chains = new Map<string, Promise<unknown>>();
  private lastRequests = "";
  private refreshTimer: NodeJS.Timeout | undefined;
  private lastRefresh = 0;

  private origins: OriginLog;

  constructor(private deps: RunEngineDeps) {
    super();
    this.origins = new OriginLog(deps.store);
    const db = deps.store.db;
    db.exec(`CREATE TABLE IF NOT EXISTS runs (
      id TEXT PRIMARY KEY, created INTEGER NOT NULL, updated INTEGER NOT NULL, status TEXT NOT NULL, part TEXT, json TEXT NOT NULL
    ); CREATE INDEX IF NOT EXISTS runs_updated ON runs(updated);`);
    const saved = deps.store.getState<Inflight>(INFLIGHT);
    const watched = saved?.planWatch ?? [];
    const finals: Plan[] = [];
    const rows = db.prepare("SELECT json FROM runs WHERE status IN ('draft','active','paused')").all() as { json: string }[];
    for (const r of rows) {
      const run = JSON.parse(r.json) as Run;
      for (const t of run.pieces)
        for (const rec of t.ops) {
          const key = keyOf(run.id, t.pieceNo, rec.opId);
          if (rec.status !== "running") continue;
          // A step waiting on a plan keeps waiting: the plan came back too (paused, for Will to continue).
          const pw = watched.find(([, w]) => keyOf(w.runId, w.piece, w.opId) === key);
          const plan = pw ? deps.plans.get(pw[0]) : undefined;
          if (pw && plan) {
            this.planWatch.set(pw[0], pw[1]);
            if (PLAN_FINAL.has(plan.status)) finals.push(plan);
            continue;
          }
          // A cut keeps watching its job: the machine plays the file on its own.
          const jw = saved?.jobWatch;
          if (jw && keyOf(jw.runId, jw.piece, jw.opId) === key) {
            this.watchedJob = jw;
            this.jobUnseen = true;
            continue;
          }
          rec.status = "failed";
          rec.note = "The server restarted while this op was running. Check the machine, then retry or override.";
          rec.gateResults = [...rec.gateResults, { label: "interrupted", ok: false, detail: rec.note }];
        }
      this.runs.set(run.id, run);
      this.persist(run);
    }
    const live = (k: string) => this.runs.has(k.split("|")[0] ?? "");
    for (const [k, v] of saved?.adjusts ?? []) if (live(k)) this.adjusts.set(k, v);
    for (const [k, v] of saved?.adhoc ?? []) if (live(k)) this.adhoc.set(k, v);
    for (const [k, v] of saved?.startedBy ?? []) if (live(k)) this.startedBy.set(k, v);
    this.restoring = false;
    this.saveInflight();
    deps.plans.on("plan", (p) => this.onPlan(p));
    deps.jobs.on("job", (j) => this.onJob(j));
    deps.onStatus?.(() => {
      this.checkUnseenJob();
      const state = deps.machine.lastStatus?.state;
      if (state !== this.lastState) {
        this.lastState = state;
        if (state === "Alarm") this.suctionOk = false; // an e-stop or alarm turns the suction off
        if (state === "Idle") this.askSuction();
      }
      this.scheduleRefresh();
    });
    for (const run of this.runs.values()) void this.serial(run.id, () => this.ensureCursor(run));
    // A plan that finished just before the restart, before its step heard about it.
    for (const p of finals) this.onPlan(p);
  }

  private saveInflight(): void {
    if (this.restoring) return;
    const v: Inflight = { planWatch: [...this.planWatch], jobWatch: this.watchedJob, adjusts: [...this.adjusts], adhoc: [...this.adhoc], startedBy: [...this.startedBy] };
    this.deps.store.setState(INFLIGHT, v);
  }

  /** After a restart: the machine reports Idle with no file playing, so the watched cut ended unseen. */
  private checkUnseenJob(): void {
    if (!this.jobUnseen || !this.watchedJob) return;
    const st = this.deps.machine.lastStatus;
    if (!st || JOB_ACTIVE.has(this.deps.jobs.state.phase)) return;
    if ((st.state === "Idle" && !st.progress) || st.state === "Alarm") this.onJob(this.deps.jobs.state);
  }

  // ---------- queries ----------

  get(id: string): Run | undefined {
    const hit = this.runs.get(id);
    if (hit) return hit;
    const r = this.deps.store.db.prepare("SELECT json FROM runs WHERE id = ?").get(id) as { json: string } | undefined;
    return r ? (JSON.parse(r.json) as Run) : undefined;
  }

  /** Recent runs, newest first (live objects for unfinished runs). */
  list(limit = 20): Run[] {
    const rows = this.deps.store.db.prepare("SELECT id, json FROM runs ORDER BY updated DESC LIMIT ?").all(limit) as { id: string; json: string }[];
    return rows.map((r) => this.runs.get(r.id) ?? (JSON.parse(r.json) as Run));
  }

  /** Unfinished runs (draft, active, paused). */
  open(): Run[] {
    return [...this.runs.values()].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  processOf(run: Run): Process {
    const p = this.deps.processes.get(run.processId, run.processVersion);
    if (!p) throw new Error(`Process ${run.processId} v${run.processVersion} is missing`);
    return p;
  }

  eta(run: Run): number | undefined {
    return runEta(run, this.deps.processes.get(run.processId, run.processVersion));
  }

  /** What the UI should ask right now: one request per active run, plus ad-hoc adjustments. */
  requests(): HumanRequest[] {
    const out: HumanRequest[] = [];
    for (const run of this.open()) {
      if (run.status !== "active" || !run.cursor) continue;
      let c: Ctx;
      try {
        c = this.ctx(run.id, run.cursor.piece, run.cursor.opId);
      } catch {
        continue;
      }
      const r = this.requestFor(c);
      if (r) out.push(r);
    }
    for (const [key, a] of this.adhoc) {
      const [runId, piece, opId] = key.split("|") as [string, string, string];
      out.push({ kind: "approve_adjust", runId, piece: Number(piece), opId, diff: a.diff });
    }
    for (const [key, m] of this.marks) {
      const [runId, piece, opId] = key.split("|") as [string, string, string];
      const run = this.runs.get(runId);
      const op = run ? this.processOf(run).ops.find((o) => o.id === opId) : undefined;
      out.push({ kind: "mark_op", runId, piece: Number(piece), opId, title: op ? `${op.label} ${op.title}` : opId, status: m.status, reason: m.reason });
    }
    return out;
  }

  // ---------- work done outside the run (copilot plans, by hand) ----------

  /** Which open run and piece a step belongs to: the run given, else the most recent open run with that step; its current piece. */
  resolveStep(opId: string, runId?: string | undefined, piece?: number | undefined): { runId: string; piece: number } {
    const runs = runId ? [this.mustOpen(runId)] : this.open().filter((r) => (r.status === "active" || r.status === "paused") && this.processOf(r).ops.some((o) => o.id === opId)).sort((a, b) => b.updatedAt - a.updatedAt);
    const run = runs[0];
    if (!run) {
      const last = runId ? undefined : this.list(20).find((r) => this.deps.processes.get(r.processId, r.processVersion)?.ops.some((o) => o.id === opId));
      const was = last ? ` The last run with it, "${last.name}", is ${last.status}.` : "";
      throw new Error(`No open run has a step ${opId}.${was} Will can start a run at that step (Part → Steps → ▶ Run on the step → Start here), or reopen the last one.`);
    }
    if (!this.processOf(run).ops.some((o) => o.id === opId)) throw new Error(`Run ${run.name} has no step ${opId}`);
    const p = piece ?? run.cursor?.piece ?? run.pieces.find((t) => t.status !== "done" && t.status !== "scrapped")?.pieceNo;
    if (p === undefined) throw new Error(`Run ${run.name} has no piece left`);
    return { runId: run.id, piece: p };
  }

  /** The copilot asks to mark a step done or skipped; it shows in the Now bar for Will to confirm. */
  requestMark(opId: string, status: "passed" | "skipped", reason: string, by: Actor, at: { runId?: string | undefined; piece?: number | undefined } = {}): { runId: string; piece: number; opId: string } {
    const why = reason.trim();
    if (!why) throw new Error("Say what was done, or why to skip it");
    const { runId, piece } = this.resolveStep(opId, at.runId, at.piece);
    const c = this.ctx(runId, piece, opId);
    if (c.rec.status === "running") throw new Error(`${c.op.label} is running in the run; it will finish there`);
    if (FINISHED.has(c.rec.status)) throw new Error(`${c.op.label} is already ${c.rec.status} on piece ${piece}`);
    this.marks.set(keyOf(runId, piece, opId), { status, reason: why, by });
    this.log("run.op.mark_requested", this.tag(c, { status, reason: why, by }));
    this.refresh();
    return { runId, piece, opId };
  }

  /**
   * Mark a step done or skipped. Will's mark (by "ui") is recorded at once; an agent's waits for
   * Will in the Now bar unless Settings → Features lets agents mark steps themselves.
   */
  async mark(
    opId: string,
    status: "passed" | "skipped",
    reason: string,
    by: Actor,
    at: { runId?: string | undefined; piece?: number | undefined } = {},
  ): Promise<{ runId: string; piece: number; opId: string; marked: boolean }> {
    const direct = by === "ui" || this.deps.aiMarksSteps?.() === true;
    if (!direct) return { ...this.requestMark(opId, status, reason, by, at), marked: false };
    const why = reason.trim() || (by === "ui" ? (status === "passed" ? "Marked done by Will" : "Skipped by Will") : "");
    if (!why) throw new Error("Say what was done, or why to skip it");
    const { runId, piece } = this.resolveStep(opId, at.runId, at.piece);
    await this.serial(runId, async () => {
      const c = this.ctx(runId, piece, opId);
      if (c.rec.status === "running") throw new Error(`${c.op.label} is running in the run; it will finish there`);
      if (FINISHED.has(c.rec.status)) throw new Error(`${c.op.label} is already ${c.rec.status} on piece ${piece}`);
      await this.markOp(c, status, why, {}, undefined, by);
    });
    return { runId, piece, opId, marked: true };
  }

  /** Will answers a mark_op request. */
  answerMark(runId: string, piece: number, opId: string, ok: boolean): Promise<void> {
    return this.serial(runId, async () => {
      const key = keyOf(runId, piece, opId);
      const m = this.marks.get(key);
      if (!m) throw new Error("That request is gone");
      this.marks.delete(key);
      if (!ok) {
        this.refresh();
        return;
      }
      await this.markOp(this.ctx(runId, piece, opId), m.status, m.reason, {}, undefined, m.by);
    });
  }

  /**
   * "Start here": the earlier steps on this piece were done before (or aren't needed). Every
   * unfinished earlier step is recorded as done (or skipped) in one go, then the run moves to this
   * step. Machine steps still wait for Start. An agent may only do this when Settings lets agents
   * mark steps; otherwise Will does it in the UI.
   */
  startFrom(runId: string, piece: number, opId: string, earlier: "passed" | "skipped", by: Actor, note?: string | undefined): Promise<{ marked: string[] }> {
    if (by !== "ui" && this.deps.aiMarksSteps?.() !== true)
      return Promise.reject(new Error("Will starts a run part-way himself: on the step, ▶ Run → \"Start here\" (it marks the earlier steps done). Tell him which step to pick."));
    return this.serial(runId, async () => {
      const run = this.mustOpen(runId);
      const proc = this.processOf(run);
      const idx = proc.ops.findIndex((o) => o.id === opId);
      if (idx < 0) throw new Error(`No step ${opId} in ${proc.name} v${proc.version}`);
      const trav = run.pieces.find((t) => t.pieceNo === piece);
      if (!trav) throw new Error(`No piece ${piece} in run ${run.name}`);
      if (!trav.ops.some((r) => r.opId === opId)) throw new Error(`${proc.ops[idx]!.label} isn't in run ${run.name}`);
      if (this.busy(run)) throw new Error("A step is running in this run; wait for it to finish (or stop it) first");
      const why = note?.trim() || (earlier === "passed" ? `Done before the run started at ${proc.ops[idx]!.label}` : `Skipped: the run started at ${proc.ops[idx]!.label}`);
      const marked: string[] = [];
      const now = Date.now();
      for (const o of proc.ops.slice(0, idx)) {
        const rec = trav.ops.find((r) => r.opId === o.id);
        if (!rec || FINISHED.has(rec.status)) continue;
        const key = keyOf(runId, piece, o.id);
        rec.status = earlier;
        rec.note = why;
        rec.startedAt ??= now;
        rec.finishedAt = now;
        this.marks.delete(key);
        this.adhoc.delete(key);
        this.adjusts.delete(key);
        this.preflights.delete(key);
        this.startedBy.delete(key);
        marked.push(`${o.label} ${o.title}`);
        this.log(earlier === "passed" ? "run.op.passed" : "run.op.skipped", { runId, piece, opId: o.id, by, marked: true, reason: why });
      }
      if (trav.status === "pending") trav.status = "in_progress";
      this.log("run.started_from", { runId, piece, opId, earlier, marked: marked.length, by });
      await this.moveTo(run, piece, opId, by);
      return { marked };
    });
  }

  /**
   * "Redo from here": this step and every later one on the piece start over (a scrapped board, a
   * cut that went wrong). Their old results are logged, the piece is live again, and the run moves
   * to this step. A finished or ended run is reopened first.
   */
  redoFrom(runId: string, piece: number, opId: string, by: Actor): Promise<{ reset: string[] }> {
    return this.serial(runId, async () => {
      if (!this.runs.has(runId)) this.reopenNow(runId, by);
      const run = this.mustOpen(runId);
      const proc = this.processOf(run);
      const idx = proc.ops.findIndex((o) => o.id === opId);
      if (idx < 0) throw new Error(`No step ${opId} in ${proc.name} v${proc.version}`);
      const trav = run.pieces.find((t) => t.pieceNo === piece);
      if (!trav) throw new Error(`No piece ${piece} in run ${run.name}`);
      if (this.busy(run)) throw new Error("A step is running in this run; wait for it to finish (or stop it) first");
      const reset: string[] = [];
      for (const o of proc.ops.slice(idx)) {
        const rec = trav.ops.find((r) => r.opId === o.id);
        if (!rec || rec.status === "pending") continue;
        const key = keyOf(runId, piece, o.id);
        this.log("run.op.reset", { runId, piece, opId: o.id, by, previous: rec.status, values: rec.values });
        Object.assign(rec, freshRecord(o.id), { planIds: rec.planIds, offsetChanges: rec.offsetChanges });
        this.preflights.delete(key);
        this.adjusts.delete(key);
        this.adhoc.delete(key);
        this.marks.delete(key);
        reset.push(`${o.label} ${o.title}`);
      }
      if (trav.status === "scrapped") trav.notes.push(`Back in the run: redone from ${proc.ops[idx]!.label}`);
      if (trav.status !== "in_progress") trav.status = "in_progress";
      // the cursor may sit on a step just reset to pending: moveTo starts it over either way
      if (run.cursor && run.cursor.piece === piece && proc.ops.findIndex((o) => o.id === run.cursor!.opId) >= idx) run.cursor = undefined;
      this.log("run.redo_from", { runId, piece, opId, reset: reset.length, by });
      await this.moveTo(run, piece, opId, by);
      return { reset };
    });
  }

  /** Bring a done or ended run back, paused: to redo steps or carry on where it stopped. */
  reopenRun(runId: string, by: Actor): Promise<Run> {
    return this.serial(runId, async () => {
      if (this.runs.has(runId)) return this.runs.get(runId)!;
      return this.reopenNow(runId, by);
    });
  }

  private reopenNow(runId: string, by: Actor): Run {
    const run = this.get(runId);
    if (!run) throw new Error(`No run ${runId}`);
    if (run.status !== "done" && run.status !== "aborted") throw new Error(`Run ${run.name} is ${run.status}`);
    this.processOf(run); // its process version must still be known
    const was = run.status;
    run.status = "paused";
    run.cursor = undefined;
    this.runs.set(run.id, run);
    this.log("run.reopened", { runId, was, by });
    this.touch(run);
    return run;
  }

  /**
   * "Set aside": Will is doing something else now. Every active run pauses where it is (its steps
   * keep their state; Resume carries on) and the copilot's waiting run requests (mark this step,
   * apply this adjustment) are dropped. Nothing touches the machine: a step already running keeps
   * running, and Stop is what halts motion.
   */
  async setAside(by: Actor): Promise<{ paused: string[]; dropped: number; stillRunning: string[] }> {
    const paused: string[] = [];
    const stillRunning: string[] = [];
    let dropped = 0;
    for (const run of this.open()) {
      await this.serial(run.id, async () => {
        if (!this.runs.has(run.id)) return;
        for (const m of [this.marks, this.adhoc] as Map<string, unknown>[])
          for (const k of [...m.keys()])
            if (k.startsWith(`${run.id}|`)) {
              m.delete(k);
              dropped++;
            }
        if (this.busy(run)) stillRunning.push(run.name);
        if (run.status === "active") {
          run.status = "paused";
          paused.push(run.name);
          this.log("run.paused", { runId: run.id, by, setAside: true });
        }
        this.touch(run);
      });
    }
    this.log("run.set_aside", { by, paused, dropped, stillRunning });
    this.refresh();
    return { paused, dropped, stillRunning };
  }

  /** Record a step as done (values and gates as if the run had done it) or skipped, then move the run on. */
  private async markOp(c: Ctx, status: "passed" | "skipped", note: string, values: Record<string, number>, planId: string | undefined, by: Actor): Promise<void> {
    if (planId && !c.rec.planIds.includes(planId)) c.rec.planIds.push(planId);
    c.rec.note = note;
    c.rec.startedAt ??= Date.now();
    this.marks.delete(c.key);
    if (status === "skipped") {
      c.rec.status = "skipped";
      c.rec.finishedAt = Date.now();
      this.log("run.op.skipped", this.tag(c, { reason: note, by }));
      if (c.run.status === "active") await this.advance(c.run);
      else this.touch(c.run);
      return;
    }
    // A plan's captures are checked like the run's own; a step marked done by hand has nothing to check.
    if (c.run.status === "active" && (planId !== undefined || Object.keys(values).length > 0)) return this.finishOp(c, values);
    Object.assign(c.rec.values, values);
    c.rec.status = "passed";
    c.rec.finishedAt = Date.now();
    this.startedBy.delete(c.key);
    this.adjusts.delete(c.key);
    this.log("run.op.passed", this.tag(c, { values: c.rec.values, by, marked: true }));
    if (c.run.status === "active") await this.advance(c.run);
    else this.touch(c.run); // a paused run: record it without moving the cursor
  }

  /** A plan that said which step it does ended cleanly: that step is done, with the plan's captures. */
  private onPlanForOp(p: Plan & { forOp: NonNullable<Plan["forOp"]> }): void {
    let at: { runId: string; piece: number };
    try {
      at = this.resolveStep(p.forOp.opId, p.forOp.runId, p.forOp.piece);
    } catch (e) {
      this.log("run.op.forop_unmatched", { plan: p.id, forOp: p.forOp, error: (e as Error).message });
      return;
    }
    void this.serial(at.runId, async () => {
      const c = this.ctx(at.runId, at.piece, p.forOp.opId);
      if (c.rec.planIds.includes(p.id) || FINISHED.has(c.rec.status) || c.rec.status === "running") return;
      await this.markOp(c, "passed", `Done by ${p.source} plan "${p.title}"`, flattenCaptures(p.results), p.id, p.source);
    });
  }

  /** Ops in unfinished runs of this part that still need a file (for pull safety and diff summaries). */
  activeFiles(partId: string): ActiveFileUse[] {
    const out: ActiveFileUse[] = [];
    for (const run of this.runs.values()) {
      if (run.partId !== partId) continue;
      let proc: Process;
      try {
        proc = this.processOf(run);
      } catch {
        continue;
      }
      for (const op of proc.ops) {
        if (op.kind !== "cut") continue;
        const recs = run.pieces.filter((t) => t.status !== "scrapped").map((t) => t.ops.find((r) => r.opId === op.id));
        const remaining = recs.some((r) => r && !FINISHED.has(r.status));
        if (!remaining) continue;
        out.push({ runId: run.id, opId: op.id, path: op.file, running: recs.some((r) => r?.status === "running") });
      }
    }
    return out;
  }

  // ---------- run lifecycle ----------

  createRun(i: { processId: string; quantity: number; order: RunOrder; name: string | undefined; scope?: string[] | undefined }): Run {
    const proc = this.deps.processes.latest(i.processId);
    if (!proc) throw new Error(`No process ${i.processId}`);
    const quantity = Math.floor(i.quantity);
    if (!(quantity >= 1 && quantity <= 999)) throw new Error("Quantity must be 1-999");
    const scope = i.scope && i.scope.length ? proc.ops.filter((o) => i.scope!.includes(o.id)).map((o) => o.id) : undefined;
    const missing = (i.scope ?? []).filter((id) => !proc.ops.some((o) => o.id === id));
    if (missing.length) throw new Error(`No step ${missing.join(", ")} in ${proc.name}`);
    const scopedName = (): string | undefined => {
      if (!scope) return undefined;
      const ops = proc.ops.filter((o) => scope.includes(o.id));
      const setups = [...new Set(ops.map((o) => o.setupId))];
      const whole = setups.length === 1 && setups[0] !== undefined && proc.ops.filter((o) => o.setupId === setups[0]).every((o) => scope.includes(o.id));
      if (whole) return `${proc.name}: ${proc.setups.find((x) => x.id === setups[0])?.name ?? setups[0]}`;
      return ops.length === 1 ? `${proc.name}: ${ops[0]!.label} ${ops[0]!.title}` : `${proc.name}: ${ops.length} steps`;
    };
    const now = Date.now();
    const run: Run = {
      id: randomUUID(),
      partId: proc.partId,
      processId: proc.id,
      processVersion: proc.version,
      name: i.name?.trim() || scopedName() || `${proc.name} ×${quantity}`,
      quantity,
      order: i.order,
      status: "draft",
      cursor: undefined,
      scope,
      pieces: Array.from({ length: quantity }, (_, k) => ({
        pieceNo: k + 1,
        label: undefined,
        status: "pending",
        ops: proc.ops.filter((o) => !scope || scope.includes(o.id)).map((o) => freshRecord(o.id)),
        notes: [],
      })),
      createdAt: now,
      updatedAt: now,
      opDurations: {},
    };
    this.runs.set(run.id, run);
    this.log("run.created", { runId: run.id, processId: proc.id, version: proc.version, quantity, order: i.order, scope });
    this.touch(run);
    return run;
  }

  startRun(id: string): Promise<Run> {
    return this.serial(id, async () => {
      const run = this.mustOpen(id);
      if (run.status === "active") return run;
      run.status = "active";
      this.log("run.started", { runId: id });
      await this.ensureCursor(run);
      this.touch(run);
      return run;
    });
  }

  pauseRun(id: string): Promise<Run> {
    return this.serial(id, async () => {
      const run = this.mustOpen(id);
      if (run.status !== "active") throw new Error(`Run is ${run.status}, not active`);
      run.status = "paused";
      this.log("run.paused", { runId: id });
      this.touch(run);
      return run;
    });
  }

  /** Abort the run record. Machine actions already running (a job, a plan) are not stopped: use Stop. */
  abortRun(id: string): Promise<Run> {
    return this.serial(id, async () => {
      const run = this.mustOpen(id);
      const busy = run.pieces.some((t) => t.ops.some((r) => r.status === "running"));
      run.status = "aborted";
      run.cursor = undefined;
      for (const [pid, w] of this.planWatch) if (w.runId === id) this.planWatch.delete(pid);
      if (this.jobWatch?.runId === id) this.jobWatch = undefined;
      for (const k of [...this.adhoc.keys()]) if (k.startsWith(`${id}|`)) this.adhoc.delete(k);
      for (const k of [...this.marks.keys()]) if (k.startsWith(`${id}|`)) this.marks.delete(k);
      this.followPending.delete(id);
      this.log("run.aborted", { runId: id });
      if (busy) this.emit("notify", "warning", "Run aborted", "A machine action was still running; it keeps going. Use Stop to halt the machine.");
      this.touch(run);
      this.runs.delete(id);
      return run;
    });
  }

  /** Move a run to another process version (undefined = latest). Steps already done stay done. */
  adoptProcess(runId: string, version: number | undefined): Promise<Run> {
    return this.serial(runId, async () => {
      const run = this.mustOpen(runId);
      if (run.pieces.some((t) => t.ops.some((r) => r.status === "running"))) throw new Error("An op is running; adopt the new process version after it finishes");
      const next = version === undefined ? this.deps.processes.latest(run.processId) : this.deps.processes.get(run.processId, version);
      if (!next) throw new Error(`No process ${run.processId} v${version ?? "latest"}`);
      await this.adoptNow(run, next);
      return run;
    });
  }

  /**
   * A new version of a process was saved (Steps editor, copilot, a pull): its open runs follow it,
   * keeping the steps already done. A run with a step running follows once that step ends.
   */
  followProcess(next: Process): void {
    for (const run of this.open()) {
      if (run.processId !== next.id || run.processVersion >= next.version) continue;
      if (this.busy(run)) {
        this.followPending.add(run.id);
        this.emit("notify", "info", `${run.name}: moves to v${next.version} after the running step`, "Steps already done stay done.");
        continue;
      }
      void this.serial(run.id, () => this.followNow(run.id)).catch((e: unknown) => this.log("run.follow_failed", { runId: run.id, error: (e as Error).message }));
    }
  }

  private busy(run: Run): boolean {
    return run.pieces.some((t) => t.ops.some((r) => r.status === "running"));
  }

  private async followNow(runId: string): Promise<void> {
    this.followPending.delete(runId);
    const run = this.runs.get(runId);
    const next = run ? this.deps.processes.latest(run.processId) : undefined;
    if (!run || !next || next.version <= run.processVersion || this.busy(run)) return;
    const from = run.processVersion;
    await this.adoptNow(run, next);
    this.emit("notify", "info", `${run.name} now follows v${next.version}`, `It was on v${from}. Steps already done stay done; the rest use the new steps.`);
  }

  private async adoptNow(run: Run, next: Process): Promise<void> {
    const runId = run.id;
    {
      if (next.version === run.processVersion) return;
      const from = run.processVersion;
      const inScope = (o: Op) => !run.scope || run.scope.includes(o.id);
      for (const t of run.pieces) {
        const byId = new Map(t.ops.map((r) => [r.opId, r]));
        const kept = next.ops.filter(inScope).map((o) => {
          const r = byId.get(o.id);
          return r && (FINISHED.has(r.status) || t.status === "scrapped") ? r : (r ?? freshRecord(o.id));
        });
        const history = t.ops.filter((r) => !next.ops.some((o) => o.id === r.opId && inScope(o)) && FINISHED.has(r.status));
        t.ops = [...kept, ...history];
        for (const r of t.ops) if (!FINISHED.has(r.status) && r.status !== "pending" && t.status !== "scrapped") Object.assign(r, freshRecord(r.opId));
      }
      run.processVersion = next.version;
      run.followed = { from, at: Date.now() };
      for (const k of [...this.preflights.keys()]) if (k.startsWith(`${runId}|`)) this.preflights.delete(k);
      for (const k of [...this.adjusts.keys()]) if (k.startsWith(`${runId}|`)) this.adjusts.delete(k);
      run.cursor = undefined;
      this.log("run.adopted", { runId, from, to: next.version });
      await this.ensureCursor(run);
      this.touch(run);
    }
  }

  // ---------- op actions (from the UI, copilot or MCP) ----------

  /**
   * Start a machine step (cut, probe, align). Any step can be started: one that isn't the current
   * step is moved to first, and the run goes back to its order after it. What it assumes (order,
   * tool, setup, work origin, reused values) comes back as warnings, which Will acknowledges; an AI
   * can't acknowledge them, so it asks Will instead.
   */
  startOp(runId: string, piece: number, opId: string, by: Actor, opts: { acknowledge?: boolean | undefined } = {}): Promise<void> {
    return this.serial(runId, async () => {
      const run = this.mustOpen(runId);
      const peek = this.peek(runId, piece, opId);
      if (!MACHINE_OPS.has(peek.op.kind)) throw new Error(`${peek.op.label} is a ${peek.op.kind} op; it is answered, not started`);
      if (peek.op.kind === "cut" && by !== "ui") throw new Error(`Only a person starts a cut. Ask Will to press Start for ${peek.op.label} (${peek.op.title}).`);
      const atCur = run.status === "active" && run.cursor?.piece === piece && run.cursor.opId === opId;
      if (atCur && !["pending", "ready", "blocked"].includes(peek.rec.status)) throw new Error(`${peek.op.label} is ${peek.rec.status}`);
      await Promise.all([this.checkOrigin(peek), this.checkFileTool(peek), this.checkSuction(peek)]);
      const warnings = this.warningsSync(peek);
      if (warnings.length && (by !== "ui" || opts.acknowledge !== true)) {
        if (by !== "ui") throw new Error(`Will needs to confirm ${peek.op.label} on piece ${piece} first: ${warnings.join(" ")} Ask Will to start it in the UI.`);
        throw new Error(`Check first: ${warnings.join(" ")}`);
      }
      if (!atCur) await this.moveTo(run, piece, opId, by);
      const c = this.atCursor(runId, piece, opId);
      this.accepted(c);
      if (!["pending", "ready", "blocked"].includes(c.rec.status)) throw new Error(`${c.op.label} is ${c.rec.status}`);
      const blocked = await this.blockedBy(c);
      if (blocked.length) throw new Error(`Can't start ${c.op.label}: ${blocked.join("; ")}`);
      // Moving to the step ran its preflight: warnings Will hasn't seen yet (a file that plunges onto the tool setter) ask again.
      const unseen = this.warningsSync(c).filter((x) => !warnings.includes(x));
      if (unseen.length && c.op.kind === "cut") throw new Error(`Check first: ${unseen.join(" ")}`);
      c.rec.status = "running";
      c.rec.startedAt = Date.now();
      this.startedBy.set(c.key, by);
      if (c.setup) this.lastMachineSetup = { processId: c.proc.id, setupId: c.setup.id, name: c.setup.name };
      this.log("run.op.started", this.tag(c, { by, acknowledged: warnings.length ? warnings : undefined }));
      this.touch(c.run);
      try {
        if (c.op.kind === "cut") await this.startCut(c as Ctx & { op: CutOp });
        else if (c.op.kind === "probe") await this.submit(c, this.measurePlan(c, c.op, "Probe"), "probe", by);
        else if (c.op.kind === "align") await this.submit(c, this.measurePlan(c, c.op.measure, "Measure"), "align", by);
      } catch (e) {
        this.fail(c, [{ label: "start", ok: false, detail: (e as Error).message }]);
      }
    });
  }

  /** What starting this step now would assume (warnings) and why it couldn't start (blockedBy). Changes nothing. */
  checkOp(runId: string, piece: number, opId: string): Promise<{ warnings: string[]; blockedBy: string[] }> {
    return this.serial(runId, async () => {
      const c = this.peek(runId, piece, opId);
      await Promise.all([this.checkOrigin(c), this.checkFileTool(c), this.checkSuction(c)]);
      const atCur = c.run.cursor?.piece === piece && c.run.cursor.opId === opId;
      // a step moved to gets its preflight then; don't report "preflight is running" before that
      const blockedBy = MACHINE_OPS.has(c.op.kind) ? this.blockedSync(c).filter((b) => atCur || !/^Preflight/.test(b)) : [];
      if (c.run.cursor && !atCur) {
        const cur = this.ctx(runId, c.run.cursor.piece, c.run.cursor.opId);
        if (cur.rec.status === "running") blockedBy.unshift(`${cur.op.label} is running on piece ${cur.trav.pieceNo}; wait for it to finish`);
      }
      return { warnings: this.warningsSync(c), blockedBy };
    });
  }

  /** Move the run to any step (a checklist, a measurement, or a machine step to start later). */
  gotoOp(runId: string, piece: number, opId: string, by: Actor, opts: { acknowledge?: boolean | undefined } = {}): Promise<void> {
    return this.serial(runId, async () => {
      const run = this.mustOpen(runId);
      const c = this.peek(runId, piece, opId);
      await Promise.all([this.checkOrigin(c), this.checkFileTool(c), this.checkSuction(c)]);
      const warnings = this.warningsSync(c);
      if (warnings.length && (by !== "ui" || opts.acknowledge !== true)) {
        if (by !== "ui") throw new Error(`Will needs to confirm moving to ${c.op.label} on piece ${piece}: ${warnings.join(" ")}`);
        throw new Error(`Check first: ${warnings.join(" ")}`);
      }
      this.accepted(c);
      await this.moveTo(run, piece, opId, by);
    });
  }

  /** Keep the suggested next steps inside one setup and/or some pieces until they're done ("Run setup"). */
  setFocus(runId: string, focus: { setupId: string | undefined; pieces: number[] | undefined } | undefined): Promise<Run> {
    return this.serial(runId, async () => {
      const run = this.mustOpen(runId);
      const proc = this.processOf(run);
      if (focus?.setupId !== undefined && !proc.setups.some((x) => x.id === focus.setupId)) throw new Error(`No setup ${focus.setupId} in ${proc.name}`);
      run.focus = focus && (focus.setupId !== undefined || focus.pieces?.length) ? { setupId: focus.setupId, pieces: focus.pieces?.length ? focus.pieces : undefined } : undefined;
      this.log("run.focus", { runId, focus: run.focus });
      // move on to the focus now unless the current step has started
      if (run.status !== "active") run.status = "active";
      const cur = run.cursor ? this.ctx(runId, run.cursor.piece, run.cursor.opId) : undefined;
      const curIn = cur && run.focus && (run.focus.setupId === undefined || cur.op.setupId === run.focus.setupId) && (!run.focus.pieces || run.focus.pieces.includes(cur.trav.pieceNo));
      if (!cur || (!curIn && cur.rec.status !== "running")) {
        if (cur) this.leave(cur);
        run.cursor = this.nextCursor(run, proc);
        if (!run.cursor) this.complete(run);
        else await this.arrive(run);
      }
      this.touch(run);
      return run;
    });
  }

  checklistDone(runId: string, piece: number, opId: string): Promise<void> {
    return this.serial(runId, async () => {
      const c = this.awaiting(runId, piece, opId, "manual");
      this.log("run.op.checklist", this.tag(c, {}));
      await this.finishOp(c, {});
    });
  }

  measure(runId: string, piece: number, opId: string, values: Record<string, number>, by: Actor = "ui"): Promise<OpRecord> {
    return this.serial(runId, async () => {
      const c = this.awaiting(runId, piece, opId, "measure");
      if (c.op.kind !== "measure") throw new Error("not a measure op");
      const vals: Record<string, number> = {};
      for (const f of c.op.features) {
        const v = values[f.name];
        if (typeof v !== "number" || !Number.isFinite(v)) throw new Error(`Missing measurement ${f.name} (${f.where})`);
        vals[f.name] = v;
      }
      c.rec.measurements = c.op.features.map((f) => {
        const v = vals[f.name]!;
        return { feature: f.name, value: v, nominal: f.nominal, tolMinus: f.tolMinus, tolPlus: f.tolPlus, ok: v >= f.nominal - f.tolMinus - 1e-9 && v <= f.nominal + f.tolPlus + 1e-9 };
      });
      this.log("run.op.measured", this.tag(c, { by, values: vals }));
      await this.finishOp(c, vals);
      return c.rec;
    });
  }

  checkAnswer(runId: string, piece: number, opId: string, ok: boolean): Promise<void> {
    return this.serial(runId, async () => {
      const c = this.awaiting(runId, piece, opId, "check");
      this.log("run.op.checked", this.tag(c, { ok }));
      if (!ok) {
        c.rec.values["ok"] = 0;
        this.fail(c, [{ label: c.op.kind === "check" ? c.op.question : "check", ok: false, detail: "Answered no" }]);
        return;
      }
      await this.finishOp(c, { ok: 1 });
    });
  }

  /** Approve the adjust op's diff (or an ad-hoc adjustment proposed for this op). */
  approveAdjust(runId: string, piece: number, opId: string): Promise<void> {
    return this.serial(runId, async () => {
      const key = keyOf(runId, piece, opId);
      const adhoc = this.adhoc.get(key);
      if (adhoc) {
        const c = this.ctx(runId, piece, opId);
        await this.applyAdjust(c, adhoc, true);
        return;
      }
      const c = this.awaiting(runId, piece, opId, "adjust");
      const prepared = this.adjusts.get(key) ?? (await this.prepareAdjust(c, (c.op as AdjustOp).changes, "op", undefined));
      c.rec.status = "running";
      c.rec.startedAt ??= Date.now();
      this.startedBy.set(key, "ui");
      this.touch(c.run);
      try {
        await this.applyAdjust(c, prepared, false);
      } catch (e) {
        this.fail(c, [{ label: "adjust", ok: false, detail: (e as Error).message }]);
      }
    });
  }

  alignContinue(runId: string, piece: number, opId: string): Promise<void> {
    return this.serial(runId, async () => {
      const c = this.awaiting(runId, piece, opId, "align");
      const op = c.op as AlignOp;
      const blocked = await this.blockedBy(c);
      if (blocked.length) throw new Error(`Can't re-measure: ${blocked.join("; ")}`);
      c.rec.status = "running";
      this.startedBy.set(c.key, "ui");
      this.log("run.align.continue", this.tag(c, { round: c.rec.rounds.length + 1 }));
      this.touch(c.run);
      try {
        await this.submit(c, this.measurePlan(c, op.measure, "Measure"), "align", "ui");
      } catch (e) {
        this.fail(c, [{ label: "align", ok: false, detail: (e as Error).message }]);
      }
    });
  }

  alignDone(runId: string, piece: number, opId: string): Promise<void> {
    return this.serial(runId, async () => {
      const c = this.awaiting(runId, piece, opId, "align");
      if (c.rec.rounds.length === 0) throw new Error("No alignment rounds measured yet");
      this.log("run.align.done", this.tag(c, { rounds: c.rec.rounds.length }));
      await this.finishOp(c, {});
    });
  }

  override(runId: string, piece: number, opId: string, reason: string, by: Actor = "ui"): Promise<void> {
    return this.serial(runId, async () => {
      const why = reason.trim();
      if (!why) throw new Error("Give a reason for the override");
      const c = this.atCursor(runId, piece, opId);
      if (c.rec.status === "running") throw new Error(`${c.op.label} is running; stop it first`);
      c.rec.status = "overridden";
      c.rec.note = `Overridden: ${why}`;
      c.rec.finishedAt = Date.now();
      this.log("run.op.overridden", this.tag(c, { reason: why, by }));
      await this.advance(c.run);
    });
  }

  retry(runId: string, piece: number, opId: string): Promise<void> {
    return this.serial(runId, async () => {
      const c = this.atCursor(runId, piece, opId);
      if (c.rec.status === "running") throw new Error(`${c.op.label} is running`);
      const keep = { planIds: c.rec.planIds, offsetChanges: c.rec.offsetChanges };
      Object.assign(c.rec, freshRecord(c.op.id), keep);
      this.preflights.delete(c.key);
      this.adjusts.delete(c.key);
      this.log("run.op.retry", this.tag(c, {}));
      await this.arrive(c.run);
      this.touch(c.run);
    });
  }

  scrapPiece(runId: string, piece: number, reason: string): Promise<void> {
    return this.serial(runId, async () => {
      const run = this.mustOpen(runId);
      const t = run.pieces.find((p) => p.pieceNo === piece);
      if (!t) throw new Error(`No piece ${piece}`);
      if (t.ops.some((r) => r.status === "running")) throw new Error(`Piece ${piece} has an op running; stop it first`);
      t.status = "scrapped";
      t.notes.push(`Scrapped: ${reason.trim() || "(no reason)"}`);
      for (const r of t.ops) if (!FINISHED.has(r.status)) r.status = "skipped";
      this.log("run.piece.scrapped", { runId, piece, reason });
      if (run.cursor?.piece === piece) await this.advance(run);
      else this.touch(run);
    });
  }

  /**
   * An AI (or the UI) proposes offset changes for the current op. On an adjust op waiting for
   * approval it replaces the computed diff; otherwise it becomes an extra approve_adjust request.
   * Nothing touches the machine until a person approves.
   */
  proposeAdjustment(runId: string, changes: AdjustmentInput[], reason: string, by: Actor): Promise<{ diff: OffsetDiff[]; replaced: boolean }> {
    return this.serial(runId, async () => {
      const run = this.mustOpen(runId);
      if (!run.cursor) throw new Error("Run has no current op");
      const c = this.ctx(runId, run.cursor.piece, run.cursor.opId);
      if (!changes.length) throw new Error("No changes");
      const prepared = await this.prepareAdjust(c, changes.map((ch) => ({ target: ch.target, delta: ch.delta, label: ch.label ?? ch.target })), by, reason);
      const replace = c.op.kind === "adjust" && c.rec.status === "awaiting_human";
      if (replace) this.adjusts.set(c.key, prepared);
      else this.adhoc.set(c.key, prepared);
      this.log("run.adjust.proposed", this.tag(c, { by, reason, diff: prepared.diff, replaced: replace }));
      this.touch(run);
      return { diff: prepared.diff, replaced: replace };
    });
  }

  // ---------- internals: cursor ----------

  /** The suggested next step: the first open one in the run's order, inside its focus while that has any. */
  private nextCursor(run: Run, proc: Process): Run["cursor"] {
    const live = run.pieces.filter((t) => t.status !== "scrapped").sort((a, b) => a.pieceNo - b.pieceNo);
    const open = (t: Traveler, opId: string) => {
      const r = t.ops.find((x) => x.opId === opId);
      return r !== undefined && !FINISHED.has(r.status);
    };
    const first = (pieces: Traveler[], ops: Op[]): Run["cursor"] => {
      if (run.order === "piece_major") {
        for (const t of pieces) for (const o of ops) if (open(t, o.id)) return { piece: t.pieceNo, opId: o.id };
      } else if (run.order === "op_major") {
        for (const o of ops) for (const t of pieces) if (open(t, o.id)) return { piece: t.pieceNo, opId: o.id };
      } else {
        // setup_major: each run of steps in one setup (in process order), on every piece, then the next
        const groups: Op[][] = [];
        for (const o of ops) {
          const g = groups[groups.length - 1];
          if (g && g[0]!.setupId === o.setupId) g.push(o);
          else groups.push([o]);
        }
        for (const g of groups) for (const t of pieces) for (const o of g) if (open(t, o.id)) return { piece: t.pieceNo, opId: o.id };
      }
      return undefined;
    };
    const f = run.focus;
    if (f) {
      const c = first(
        live.filter((t) => !f.pieces || f.pieces.includes(t.pieceNo)),
        proc.ops.filter((o) => f.setupId === undefined || o.setupId === f.setupId),
      );
      if (c) return c;
      this.log("run.focus.done", { runId: run.id, focus: f });
      run.focus = undefined;
    }
    return first(live, proc.ops);
  }

  private async ensureCursor(run: Run): Promise<void> {
    if (run.status !== "active") return;
    const proc = this.processOf(run);
    if (!run.cursor) run.cursor = this.nextCursor(run, proc);
    if (!run.cursor) {
      this.complete(run);
      return;
    }
    await this.arrive(run);
  }

  private async advance(run: Run): Promise<void> {
    const proc = this.processOf(run);
    for (const t of run.pieces) if (t.status !== "scrapped" && t.ops.every((r) => FINISHED.has(r.status))) t.status = "done";
    const was = run.cursor;
    run.cursor = this.nextCursor(run, proc);
    // a step marked done elsewhere moved the run: the step it was on goes back to waiting its turn
    if (was && !(run.cursor && run.cursor.piece === was.piece && run.cursor.opId === was.opId)) {
      const rec = run.pieces.find((t) => t.pieceNo === was.piece)?.ops.find((r) => r.opId === was.opId);
      if (rec && proc.ops.some((o) => o.id === was.opId)) this.leave(this.ctx(run.id, was.piece, was.opId));
    }
    if (!run.cursor) {
      this.complete(run);
      return;
    }
    await this.arrive(run);
    this.touch(run);
  }

  private complete(run: Run): void {
    run.cursor = undefined;
    run.status = "done";
    for (const t of run.pieces) if (t.status !== "scrapped") t.status = "done";
    this.log("run.done", { runId: run.id, pieces: run.pieces.filter((t) => t.status === "done").length });
    this.emit("notify", "success", `Run finished: ${run.name}`, `${run.pieces.filter((t) => t.status === "done").length} of ${run.quantity} pieces done`);
    this.touch(run);
    this.runs.delete(run.id);
  }

  /** The op at the cursor becomes current: ask the human, or wait for Start. */
  private async arrive(run: Run): Promise<void> {
    if (run.status !== "active" || !run.cursor) return;
    const c = this.ctx(run.id, run.cursor.piece, run.cursor.opId);
    if (c.trav.status === "pending") c.trav.status = "in_progress";
    if (c.rec.status === "pending") {
      this.log("run.op.arrived", this.tag(c, { kind: c.op.kind }));
      switch (c.op.kind) {
        case "cut":
        case "probe":
        case "align":
          c.rec.status = "ready";
          break;
        case "manual":
        case "measure":
        case "check":
        case "adjust":
          c.rec.status = "awaiting_human";
          c.rec.startedAt = Date.now();
          break;
      }
    }
    // Per-op preparation that may need recomputing (after restart / retry).
    if (c.op.kind === "cut" && !this.preflights.has(c.key) && ["ready", "blocked"].includes(c.rec.status)) await this.runPreflight(c as Ctx & { op: CutOp });
    await this.checkFileTool(c);
    this.askSuction();
    if (c.op.kind === "adjust" && c.rec.status === "awaiting_human" && !this.adjusts.has(c.key)) {
      try {
        this.adjusts.set(c.key, await this.prepareAdjust(c, c.op.changes, "op", undefined));
      } catch (e) {
        this.fail(c, [{ label: "adjust", ok: false, detail: (e as Error).message }]);
      }
    }
  }

  // ---------- internals: requests + requirements ----------

  private requestFor(c: Ctx): HumanRequest | undefined {
    const base = { runId: c.run.id, piece: c.trav.pieceNo, opId: c.op.id };
    const r = c.rec;
    if (r.status === "failed") {
      const failures = r.gateResults.filter((g) => !g.ok).map((g) => `${g.label}: ${g.detail}`);
      return { kind: "gate_failed", ...base, failures: failures.length ? failures : [r.note ?? "Failed"] };
    }
    if (r.status === "ready" || r.status === "blocked" || r.status === "pending") {
      if (!MACHINE_OPS.has(c.op.kind)) return undefined;
      return { kind: "start_op", ...base, title: `${c.op.label}: ${c.op.title}`, blockedBy: this.blockedSync(c), warnings: this.warningsSync(c), note: this.startNote(c), suctionOff: this.suctionOff(c) || undefined };
    }
    if (r.status !== "awaiting_human") return undefined;
    switch (c.op.kind) {
      case "manual":
        return { kind: "checklist", ...base, items: c.op.checklist, origin: this.originNeed(c) };
      case "measure":
        return { kind: "measure", ...base, features: c.op.features };
      case "check":
        // TODO(camera check): method "camera" should grab a frame and ask the vision model first; human for now.
        return { kind: "check", ...base, question: c.op.question };
      case "adjust": {
        const a = this.adjusts.get(c.key);
        return a ? { kind: "approve_adjust", ...base, diff: a.diff } : undefined;
      }
      case "align": {
        const last = r.rounds[r.rounds.length - 1];
        if (!last) return undefined;
        return { kind: "align", ...base, round: r.rounds.length, magnitude: last.magnitude, angleDeg: last.angleDeg, instruction: last.instruction, trend: r.rounds.map((x) => x.magnitude) };
      }
      default:
        return undefined;
    }
  }

  /** Reasons the op can't start now (live). */
  private blockedSync(c: Ctx): string[] {
    const out: string[] = [];
    const m = this.deps.machine;
    const st = m.lastStatus;
    if (m.connection !== "connected" && m.connection !== "stale") out.push(`Machine is ${m.connection}`);
    const active = this.deps.plans.active;
    if (active) out.push(`Plan "${active.title}" is ${active.status}`);
    const phase = this.deps.jobs.state.phase;
    if (["uploading", "starting", "running", "paused", "toolchange"].includes(phase)) out.push(`A job is ${phase}`);
    for (const req of c.op.requires) {
      // the tool in the spindle and the order of steps are warnings (warningsSync), not blocks
      if (req.kind === "tool" || req.kind === "op_passed") continue;
      const why = this.requirementFails(c, req, st);
      if (why) out.push(why);
    }
    for (const ref of this.refsUsed(c.op)) {
      if (c.trav.ops.find((x) => x.opId === ref.op)?.values[ref.name] !== undefined) continue;
      if (this.lastValue(c.run, ref.op, ref.name)) continue;
      const from = c.proc.ops.find((o) => o.id === ref.op);
      out.push(`It needs ${valueLabel(from, ref.name)} (${ref.op}.${ref.name}), which no piece has yet: run ${from ? `${from.label} (${from.title})` : ref.op} first`);
    }
    if (c.op.kind === "cut") {
      const pf = this.preflights.get(c.key);
      if (!pf) out.push("Preflight is running");
      else if (!pf.passed) out.push(`Preflight failed: ${pf.errors.join("; ")}`);
    }
    return out;
  }

  private async blockedBy(c: Ctx): Promise<string[]> {
    return this.blockedSync(c);
  }

  private requirementFails(c: Ctx, req: Requirement, st: MachineStatus | undefined): string | undefined {
    const ms = this.deps.machineState();
    switch (req.kind) {
      case "idle":
        return st?.state === "Idle" ? undefined : `Machine is ${st?.state ?? "unknown"}, not Idle`;
      case "homed":
        return this.deps.machine.homed === true ? undefined : "Machine is not homed";
      case "tool": {
        const cur = ms?.tool?.tool ?? st?.tool?.number;
        // the file changes to it itself: the machine stops and asks (startNote says so)
        return cur === req.tool || this.asksFor(c) === req.tool ? undefined : `Needs T${req.tool}; the active tool is ${cur === undefined ? "unknown" : `T${cur}`}`;
      }
      case "probe_registered": {
        const p = ms?.probe;
        if (this.asksFor(c) === (req.probe === "3d" ? 9999 : 0) && !(p?.registered && p.which === req.probe)) return undefined; // the step puts it in itself
        const name = req.probe === "3d" ? "3D probe" : "wired probe";
        if (!p?.registered) return `The ${name} is not the registered active tool (active tool ${ms?.tool?.tool ?? st?.tool?.number ?? "unknown"}); register it before probing`;
        if (p.which !== undefined && p.which !== req.probe) return `Needs the ${name}, but the ${p.which === "3d" ? "3D probe" : "wired probe"} is registered`;
        if (p.alive !== true) return `Probe signal check ${p.alive === false ? `failed${p.message ? ` (${p.message})` : ""}: reseat, retry, or test the input in diagnostics` : "has not passed yet: run the probe check"}`;
        return undefined;
      }
      case "wcs_active":
        // The engine selects the setup's WCS before every machine op, so this holds when the setup owns that slot.
        return c.setup?.wcs === req.wcs ? undefined : `Needs ${req.wcs} active, but this op's setup uses ${c.setup?.wcs ?? "no WCS"}`;
      case "preflight_passed": {
        if (c.op.kind !== "cut") return undefined;
        const pf = this.preflights.get(c.key);
        return pf?.passed ? undefined : "Preflight has not passed";
      }
      case "op_passed": {
        const r = c.trav.ops.find((x) => x.opId === req.op);
        return r && (r.status === "passed" || r.status === "overridden") ? undefined : `${c.proc.ops.find((o) => o.id === req.op)?.label ?? req.op} has not passed on piece ${c.trav.pieceNo}`;
      }
    }
  }

  private scheduleRefresh(): void {
    const gap = this.deps.refreshMs ?? 250;
    const wait = this.lastRefresh + gap - Date.now();
    if (wait <= 0) {
      this.refresh();
      return;
    }
    if (!this.refreshTimer) {
      this.refreshTimer = setTimeout(() => {
        this.refreshTimer = undefined;
        this.refresh();
      }, wait);
      this.refreshTimer.unref?.();
    }
  }

  /** Recompute ready/blocked and the request list; emit when something changed. */
  refresh(): void {
    this.lastRefresh = Date.now();
    for (const run of this.runs.values()) {
      if (run.status !== "active" || !run.cursor) continue;
      try {
        const c = this.ctx(run.id, run.cursor.piece, run.cursor.opId);
        if (c.rec.status === "ready" || c.rec.status === "blocked") {
          const next = this.blockedSync(c).length ? "blocked" : "ready";
          if (next !== c.rec.status) {
            c.rec.status = next;
            run.updatedAt = Date.now();
            this.persist(run);
            this.emit("run", run);
          }
        }
      } catch {
        /* process missing; leave it */
      }
    }
    const reqs = this.requests();
    const json = JSON.stringify(reqs);
    if (json !== this.lastRequests) {
      this.lastRequests = json;
      this.emit("requests", reqs);
    }
  }

  // ---------- internals: execution ----------

  private async runPreflight(c: Ctx & { op: CutOp }): Promise<void> {
    try {
      const bytes = await this.fileBytes(c);
      const text = bytes.toString("utf8");
      const res = await (this.deps.preflight ?? stubPreflight)({ op: c.op, setup: c.setup, path: c.op.file, text });
      this.preflights.set(c.key, { ...res, path: c.op.file });
      c.rec.gateResults = [
        ...c.rec.gateResults.filter((g) => !g.label.startsWith("preflight")),
        { label: "preflight", ok: res.passed, detail: res.passed ? (res.warnings.length ? `passed with ${res.warnings.length} warning(s)` : "passed") : res.errors.join("; ") },
        ...res.warnings.map((w) => ({ label: "preflight warning", ok: true, detail: w })),
      ];
      this.log("run.op.preflight", this.tag(c, { passed: res.passed, warnings: res.warnings, errors: res.errors }));
    } catch (e) {
      const msg = (e as Error).message;
      this.preflights.set(c.key, { passed: false, warnings: [], errors: [msg], path: c.op.file });
      c.rec.gateResults = [...c.rec.gateResults.filter((g) => !g.label.startsWith("preflight")), { label: "preflight", ok: false, detail: msg }];
    }
  }

  private async fileBytes(c: Ctx & { op: CutOp }): Promise<Buffer> {
    if (!c.run.partId) throw new Error("This process has no part, so there is no repo to read files from");
    const meta = this.deps.processes.meta(c.run.processId, c.run.processVersion);
    if (!meta?.commit) throw new Error(`Process v${c.run.processVersion} has no commit to read ${c.op.file} from`);
    const raw = await this.deps.parts.readAt(c.run.partId, meta.commit, c.op.file);
    const seg = c.op.segment;
    if (!seg) return raw;
    const lines = raw.toString("utf8").split(/\r?\n/);
    if (seg.from > lines.length) throw new Error(`Segment starts at line ${seg.from}, but ${c.op.file} has ${lines.length} lines`);
    return Buffer.from(`${lines.slice(seg.from - 1, seg.to).join("\n")}\n`, "utf8");
  }

  private async startCut(c: Ctx & { op: CutOp }): Promise<void> {
    if (c.setup) {
      await this.submit(c, { title: `${c.op.label} · piece ${c.trav.pieceNo}: select ${c.setup.wcs}`, summary: `Make ${c.setup.wcs} (${c.setup.name}) active before ${c.op.file} runs.`, steps: [this.selectStep(c.setup)] }, "cut_wcs", "ui");
      return;
    }
    await this.playCut(c);
  }

  private async playCut(c: Ctx & { op: CutOp }): Promise<void> {
    const meta = this.deps.processes.meta(c.run.processId, c.run.processVersion);
    const bytes = await this.fileBytes(c);
    const md5 = createHash("md5").update(bytes).digest("hex");
    const base = sanitizeName(basename(c.op.file));
    const name = c.op.segment ? base.replace(/(\.\w+)$/, `.L${c.op.segment.from}-${c.op.segment.to}$1`) : base;
    let file = this.deps.library.list().find((f) => f.md5 === md5 && f.name === name);
    if (!file) {
      file = this.deps.library.add(name, new Uint8Array(bytes));
      this.emit("library");
    }
    c.rec.ran = { path: c.op.file, md5, commit: meta?.commit };
    this.jobWatch = { runId: c.run.id, piece: c.trav.pieceNo, opId: c.op.id, started: false };
    this.log("run.op.cut", this.tag(c, { path: c.op.file, md5, commit: meta?.commit, library: file.id, sdName: file.name }));
    this.touch(c.run);
    try {
      await this.deps.jobs.runLibraryFile(file.id, "ui");
    } catch (e) {
      this.jobWatch = undefined;
      throw e;
    }
  }

  private selectStep(setup: Setup): StepInput {
    return { description: `Select ${setup.wcs} (${setup.name}'s zero)`, gcode: [setup.wcs], risk: "low", expect: `${setup.wcs} is the active work offset` };
  }

  private measurePlan(c: Ctx, spec: { routine: string | undefined; params: Record<string, number | string> | undefined; plan: PlanInput | undefined }, verb: string): PlanInput {
    const scope = this.scope(c);
    const input = spec.plan ? fillPlan(spec.plan, scope) : routinePlan(spec.routine ?? "", spec.params ?? {}, scope, c.setup);
    const steps = c.setup ? [this.selectStep(c.setup), ...input.steps] : input.steps;
    const round = c.op.kind === "align" ? ` (round ${c.rec.rounds.length + 1})` : "";
    return { title: `${c.op.label} · piece ${c.trav.pieceNo}: ${verb} ${input.title}${round}`, summary: `${c.run.name} — ${c.op.title}. ${input.summary}`, steps };
  }

  private async submit(c: Ctx, input: PlanInput, purpose: Purpose, by: Actor): Promise<void> {
    const plan = await this.deps.plans.submit(input, by, { preApproved: by === "ui" });
    c.rec.planIds.push(plan.id);
    this.log("run.op.plan", this.tag(c, { planId: plan.id, purpose, status: plan.status }));
    if (plan.status === "rejected") throw new Error(`Plan rejected by the safety check: ${plan.message ?? ""}`);
    this.planWatch.set(plan.id, { runId: c.run.id, piece: c.trav.pieceNo, opId: c.op.id, purpose, by });
    this.touch(c.run);
    const now = this.deps.plans.get(plan.id);
    if (now && PLAN_FINAL.has(now.status)) this.onPlan(now);
  }

  private onPlan(p: Plan): void {
    if (p.forOp && p.status === "done" && !this.planWatch.has(p.id)) return this.onPlanForOp(p as Plan & { forOp: NonNullable<Plan["forOp"]> });
    const w = this.planWatch.get(p.id);
    if (!w || !PLAN_FINAL.has(p.status)) return;
    this.planWatch.delete(p.id);
    void this.serial(w.runId, async () => {
      const run = this.runs.get(w.runId);
      if (!run || run.status === "aborted") return;
      let c: Ctx;
      try {
        c = this.ctx(w.runId, w.piece, w.opId);
      } catch {
        return;
      }
      const ok = p.status === "done";
      const why = `Plan "${p.title}" ${p.status}${p.message ? `: ${p.message}` : ""}`;
      try {
        switch (w.purpose) {
          case "probe": {
            if (!ok) return this.fail(c, [{ label: "probe", ok: false, detail: why }]);
            const values = flattenCaptures(p.results);
            const op = c.op as Extract<Op, { kind: "probe" }>;
            const scopeVals = { ...values };
            for (const [name, expr] of Object.entries(op.outputs)) scopeVals[name] = evaluate(expr, scopeOf(scopeVals, this.opsValues(c)));
            return await this.finishOp(c, scopeVals);
          }
          case "align":
            if (!ok) return this.fail(c, [{ label: "align measure", ok: false, detail: why }]);
            return await this.alignRound(c, flattenCaptures(p.results), w.by);
          case "present":
            c.rec.status = "awaiting_human";
            this.touch(c.run);
            if (!ok) this.notice("warning", `${c.op.label}: could not present the high side`, why, runTopic(c.run.id));
            return;
          case "cut_wcs":
            if (!ok) return this.fail(c, [{ label: "select WCS", ok: false, detail: why }]);
            return await this.playCut(c as Ctx & { op: CutOp });
          case "adjust_wcs":
          case "adhoc_wcs": {
            const adhoc = w.purpose === "adhoc_wcs";
            const prepared = adhoc ? this.adhoc.get(c.key) : this.adjusts.get(c.key);
            if (!ok || !prepared) {
              if (adhoc) {
                this.notice("error", "Adjustment not applied", why, runTopic(c.run.id));
                return;
              }
              return this.fail(c, [{ label: "select WCS", ok: false, detail: why }]);
            }
            return await this.writeOffsets(c, prepared, adhoc);
          }
          case "adjust":
          case "adhoc": {
            const adhoc = w.purpose === "adhoc";
            const prepared = adhoc ? this.adhoc.get(c.key) : this.adjusts.get(c.key);
            if (!ok) {
              if (adhoc) {
                this.notice("error", "Adjustment not applied", why, runTopic(c.run.id));
                return;
              }
              return this.fail(c, [{ label: "adjust", ok: false, detail: why }]);
            }
            return await this.offsetsApplied(c, prepared, adhoc);
          }
        }
      } catch (e) {
        this.fail(c, [{ label: w.purpose, ok: false, detail: (e as Error).message }]);
      }
    });
  }

  private onJob(j: JobState): void {
    const w = this.jobWatch;
    if (!w) return;
    const unseen = this.jobUnseen;
    this.jobUnseen = false;
    if (JOB_ACTIVE.has(j.phase)) {
      if (!w.started) {
        w.started = true;
        this.saveInflight();
      }
      return;
    }
    if (!w.started && !unseen) return;
    this.jobWatch = undefined;
    void this.serial(w.runId, async () => {
      const run = this.runs.get(w.runId);
      if (!run) return;
      let c: Ctx;
      try {
        c = this.ctx(w.runId, w.piece, w.opId);
      } catch {
        return;
      }
      if (c.rec.status !== "running") return;
      if (j.phase === "done" && !unseen) {
        this.log("run.op.job_done", this.tag(c, { path: j.path }));
        await this.finishOp(c, await this.readStores(c));
      } else if (unseen) {
        const what = w.started ? "The cut ended while the server was restarting, so the server didn't see how it went." : "The server restarted before the cut started.";
        this.log("run.op.job_unseen", this.tag(c, { started: w.started }));
        this.fail(c, [{ label: "restart", ok: false, detail: `${what} Check the part, then override this step if it's good, or run it again.` }]);
      } else this.fail(c, [{ label: "job", ok: false, detail: `Job ${j.phase}${j.message ? `: ${j.message}` : ""}` }]);
    });
  }

  /** A cut's stored values: what its file left in work origin slots, read once with `$#` at the end. */
  private async readStores(c: Ctx): Promise<Record<string, number>> {
    const stores = c.op.kind === "cut" ? c.op.stores : undefined;
    if (!stores || !Object.keys(stores).length || !this.deps.readOffsets) return {};
    let off: Offsets;
    try {
      off = await this.deps.readOffsets();
    } catch (e) {
      this.log("run.op.stores_unread", this.tag(c, { error: (e as Error).message }));
      return {};
    }
    const out: Record<string, number> = {};
    for (const [key, st] of Object.entries(stores)) {
      const at = storedSlot(st.from);
      const v = at ? off.wcs[at.slot as keyof Offsets["wcs"]]?.[at.axis.toLowerCase() as "x" | "y" | "z" | "a" | "b"] : undefined;
      if (typeof v === "number" && Number.isFinite(v)) out[key] = v;
    }
    this.log("run.op.stores_read", this.tag(c, { values: out }));
    return out;
  }

  private async alignRound(c: Ctx, captures: Record<string, number>, by: Actor): Promise<void> {
    const op = c.op as AlignOp;
    const ops = this.opsValues(c);
    const vals: Record<string, number> = { ...captures };
    const magnitude = evaluate(op.error.magnitude, scopeOf(vals, ops));
    vals["magnitude"] = magnitude;
    vals["amount"] = magnitude;
    let angle: number | undefined;
    if (op.error.angleDeg) {
      angle = norm360(evaluate(op.error.angleDeg, scopeOf(vals, ops)));
      vals["angle"] = angle;
    }
    c.rec.values = vals;
    const scope = scopeOf(vals, ops);
    const instruction = fillTemplate(op.instruction, scope);
    c.rec.rounds.push({ ts: Date.now(), magnitude, angleDeg: angle, instruction });
    this.log("run.align.round", this.tag(c, { round: c.rec.rounds.length, magnitude, angleDeg: angle, instruction }));
    const gates = this.gateResults(c);
    if (op.passIf.length > 0 && gates.every((g) => g.ok)) {
      await this.finishOp(c, {});
      return;
    }
    if (c.rec.rounds.length >= op.maxRounds) {
      this.fail(c, [...gates.filter((g) => !g.ok), { label: `max ${op.maxRounds} rounds`, ok: false, detail: `still ${fmtNum(magnitude)} ${op.error.unit} after ${c.rec.rounds.length} rounds` }]);
      return;
    }
    if (op.present) {
      const line = fillTemplate(op.present, scope);
      const cz = c.setup?.clearanceZ ?? -1;
      await this.submit(
        c,
        {
          title: `${op.label} · piece ${c.trav.pieceNo}: present the high side`,
          summary: `Turn the high side toward you so it can be adjusted: ${line}.`,
          steps: [
            { description: `Retract Z to clearance (machine Z ${fmtNum(cz)})`, gcode: [`G90 G53 G0 Z${fmtNum(cz)}`], risk: "low" },
            { description: `Present the high side (${line})`, gcode: [line], risk: "medium" },
          ],
        },
        "present",
        by,
      );
      return;
    }
    c.rec.status = "awaiting_human";
    this.touch(c.run);
  }

  /** Turn adjust changes (expressions or deltas) into an offset diff. */
  private async prepareAdjust(c: Ctx, changes: ({ target: string; label: string } & ({ expr: string } | { delta: number }))[], source: PreparedAdjust["source"], reason: string | undefined): Promise<PreparedAdjust> {
    const scope = this.scope(c);
    const diff: OffsetDiff[] = [];
    const offsets: OffsetEdit[] = [];
    const values: Record<string, number> = {};
    const cache = new Map<WcsSlot, Vec3 | undefined>();
    for (const ch of changes) {
      const value = "delta" in ch ? ch.delta : evaluate(ch.expr, scope);
      if (!Number.isFinite(value)) throw new Error(`${ch.label}: not a number`);
      const m = /^(set:)?(G5[4-9]|wcs)\.([XYZ])$/i.exec(ch.target.trim());
      if (m) {
        const wcs = (m[2]!.toLowerCase() === "wcs" ? c.setup?.wcs : m[2]!.toUpperCase()) as WcsSlot | undefined;
        if (!wcs) throw new Error(`${ch.target}: this op has no setup, so "wcs" means nothing`);
        const axis = m[3]!.toLowerCase() as "x" | "y" | "z";
        if (!cache.has(wcs)) cache.set(wcs, await this.deps.readWcs(wcs).catch(() => undefined));
        const before = cache.get(wcs)?.[axis];
        let delta = value;
        if (m[1]) {
          if (before === undefined) throw new Error(`${ch.target}: can't read ${wcs} to compute the change`);
          delta = value - before;
        }
        if (Math.abs(delta) > 50) throw new Error(`${ch.label}: change of ${fmtNum(delta)} mm is implausibly large; refusing`);
        offsets.push({ wcs, axis, delta, label: ch.label });
        diff.push({ target: `${wcs}.${axis.toUpperCase()}`, before, after: before === undefined ? undefined : before + delta });
      } else {
        const name = ch.target.replace(/[^\w]/g, "_");
        values[name] = value;
        diff.push({ target: name, before: c.rec.values[name], after: value });
      }
    }
    const slots = new Set(offsets.map((o) => o.wcs));
    if (slots.size > 1) throw new Error(`One adjustment can change one WCS; this one changes ${[...slots].join(" and ")}`);
    return { diff, offsets, values, source, reason };
  }

  private async applyAdjust(c: Ctx, a: PreparedAdjust, adhoc: boolean): Promise<void> {
    if (a.offsets.length === 0) {
      if (adhoc) {
        Object.assign(c.rec.values, a.values);
        this.adhoc.delete(c.key);
        this.log("run.adjust.applied", this.tag(c, { values: a.values, adhoc }));
        this.touch(c.run);
        return;
      }
      await this.finishOp(c, a.values);
      return;
    }
    const blocked = this.blockedSync({ ...c, op: { ...c.op, kind: "manual", checklist: [], requires: [{ kind: "idle" }] } as Op });
    if (blocked.length) throw new Error(`Can't apply the adjustment now: ${blocked.join("; ")}`);
    const wcs = a.offsets[0]!.wcs;
    await this.submit(
      c,
      { title: `${c.op.label} · piece ${c.trav.pieceNo}: select ${wcs}`, summary: `Make ${wcs} active so the offset change is computed from its work position.`, steps: [{ description: `Select ${wcs}`, gcode: [wcs], risk: "low" }] },
      adhoc ? "adhoc_wcs" : "adjust_wcs",
      "ui",
    );
  }

  private async writeOffsets(c: Ctx, a: PreparedAdjust, adhoc: boolean): Promise<void> {
    await this.freshStatus();
    const wpos = this.deps.machine.lastStatus?.wpos;
    if (!wpos) throw new Error("No machine position to compute the offset change from");
    const wcs = a.offsets[0]!.wcs;
    const before = await this.deps.readWcs(wcs).catch(() => undefined);
    const words = a.offsets.map((o) => `${o.axis.toUpperCase()}${fmtNum(wpos[o.axis] - o.delta, 4)}`);
    const line = `G10 L20 P0 ${words.join(" ")}`;
    const what = a.offsets.map((o) => `${wcs}.${o.axis.toUpperCase()} ${o.delta >= 0 ? "+" : ""}${fmtNum(o.delta, 4)} mm (${o.label})`).join(", ");
    a.diff = a.offsets.map((o) => ({ target: `${wcs}.${o.axis.toUpperCase()}`, before: before?.[o.axis], after: before ? before[o.axis] + o.delta : undefined }));
    const step: StepInput = {
      description: `Shift ${what}`,
      gcode: [line],
      risk: "medium",
      expect: `${wcs} offset moves by the approved amount; the machine does not move`,
      confirmPrompt: `Write the approved offset change: ${what}?`,
    };
    await this.submit(c, { title: `${c.op.label} · piece ${c.trav.pieceNo}: apply offset change`, summary: `Approved adjustment: ${what}. Uses G10 L20 P0 relative to the current position (never L2).`, steps: [step] }, adhoc ? "adhoc" : "adjust", "ui"); // a person approved the diff
  }

  private async offsetsApplied(c: Ctx, a: PreparedAdjust | undefined, adhoc: boolean): Promise<void> {
    if (!a) return;
    const wcs = a.offsets[0]?.wcs;
    const after = wcs ? await this.deps.readWcs(wcs).catch(() => undefined) : undefined;
    const diffs = a.diff.map((d) => {
      const m = /^(G5[4-9])\.([XYZ])$/.exec(d.target);
      return m && after ? { ...d, after: after[m[2]!.toLowerCase() as "x" | "y" | "z"] } : d;
    });
    const change: OffsetChange = { id: randomUUID(), ts: Date.now(), diffs, cause: { kind: "op", runId: c.run.id, piece: c.trav.pieceNo, opId: c.op.id }, undoable: true };
    this.deps.store.log("run", "offset.change", { ...change, runId: c.run.id, piece: c.trav.pieceNo, opId: c.op.id, source: a.source, reason: a.reason });
    c.rec.offsetChanges.push(change.id);
    const values: Record<string, number> = { ...a.values };
    for (const o of a.offsets) values[`${o.wcs}_${o.axis.toUpperCase()}`] = o.delta;
    if (adhoc) {
      Object.assign(c.rec.values, values);
      this.adhoc.delete(c.key);
      this.log("run.adjust.applied", this.tag(c, { diffs, adhoc: true }));
      this.touch(c.run);
      return;
    }
    this.log("run.adjust.applied", this.tag(c, { diffs }));
    await this.finishOp(c, values);
  }

  /** Wait for the next status poll (so wpos reflects a WCS just selected). */
  private freshStatus(timeoutMs = 2000): Promise<void> {
    const start = this.deps.machine.lastStatus;
    const end = Date.now() + timeoutMs;
    return new Promise((resolve) => {
      const tick = () => {
        if (this.deps.machine.lastStatus !== start || Date.now() > end) resolve();
        else setTimeout(tick, 20);
      };
      setTimeout(tick, 20);
    });
  }

  // ---------- internals: gates ----------

  private gateResults(c: Ctx): OpRecord["gateResults"] {
    const out: OpRecord["gateResults"] = [];
    for (const m of c.rec.measurements) {
      const dev = m.value - m.nominal;
      out.push({ label: `${m.feature} ${fmtNum(m.nominal)} -${fmtNum(m.tolMinus)}/+${fmtNum(m.tolPlus)}`, ok: m.ok, detail: `measured ${fmtNum(m.value, 4)} (${dev >= 0 ? "+" : ""}${fmtNum(dev, 4)})` });
    }
    const scope = this.scope(c);
    for (const g of c.op.passIf) {
      try {
        const v = evaluate(g.expr, scope);
        out.push({ label: g.label, ok: v !== 0, detail: v !== 0 ? "ok" : `not met (${g.expr})` });
      } catch (e) {
        out.push({ label: g.label, ok: false, detail: (e as Error).message });
      }
    }
    return out;
  }

  private async finishOp(c: Ctx, values: Record<string, number>): Promise<void> {
    Object.assign(c.rec.values, values);
    const gates = this.gateResults(c);
    c.rec.gateResults = [...c.rec.gateResults.filter((g) => g.label.startsWith("preflight")), ...gates];
    if (gates.some((g) => !g.ok)) {
      this.fail(c, []);
      return;
    }
    c.rec.status = "passed";
    c.rec.finishedAt = Date.now();
    const durations = c.run.pieces.flatMap((t) => t.ops.filter((r) => r.opId === c.op.id && r.status === "passed" && r.startedAt !== undefined && r.finishedAt !== undefined).map((r) => r.finishedAt! - r.startedAt!));
    const med = median(durations);
    if (med !== undefined) c.run.opDurations[c.op.id] = med;
    this.startedBy.delete(c.key);
    this.adjusts.delete(c.key);
    this.log("run.op.passed", this.tag(c, { values: c.rec.values, gates: gates.map((g) => ({ l: g.label, ok: g.ok })) }));
    await this.advance(c.run);
  }

  private fail(c: Ctx, extra: OpRecord["gateResults"]): void {
    c.rec.status = "failed";
    c.rec.gateResults = [...c.rec.gateResults, ...extra];
    const failures = c.rec.gateResults.filter((g) => !g.ok);
    c.rec.note = failures.map((g) => `${g.label}: ${g.detail}`).join("; ") || c.rec.note;
    this.log("run.op.failed", this.tag(c, { failures }));
    this.touch(c.run);
    this.notice("warning", `${c.op.label} failed on piece ${c.trav.pieceNo}`, c.rec.note, runTopic(c.run.id));
  }

  // ---------- internals: lookup ----------

  /**
   * Earlier steps' values for this piece's expressions: the piece's own, and for any this step uses
   * that the piece doesn't have (a short run, a step started out of order), the last ones recorded.
   */
  private opsValues(c: Ctx): Record<string, Record<string, number>> {
    const own: Record<string, Record<string, number>> = Object.fromEntries(c.trav.ops.map((r) => [r.opId, { ...r.values }]));
    for (const ref of this.refsUsed(c.op)) {
      if (own[ref.op]?.[ref.name] !== undefined) continue;
      const last = this.lastValue(c.run, ref.op, ref.name, c.trav.pieceNo);
      if (last) (own[ref.op] ??= {})[ref.name] = last.value;
    }
    return own;
  }

  private scope(c: Ctx): Scope {
    return scopeOf(c.rec.values, this.opsValues(c));
  }

  /** The earlier values an op's expressions use ({ op, name }), from its checks, outputs, changes and templates. */
  private refsUsed(op: Op): { op: string; name: string }[] {
    const exprs: string[] = op.passIf.map((g) => g.expr);
    const params = (ps: Record<string, number | string> | undefined) => {
      for (const v of Object.values(ps ?? {})) if (typeof v === "string") exprs.push(v);
    };
    if (op.kind === "probe") {
      exprs.push(...Object.values(op.outputs));
      params(op.params);
    }
    if (op.kind === "adjust") exprs.push(...op.changes.map((x) => x.expr));
    if (op.kind === "align") {
      exprs.push(op.error.magnitude);
      if (op.error.angleDeg) exprs.push(op.error.angleDeg);
      exprs.push(...templateExprs(op.instruction));
      if (op.present) exprs.push(...templateExprs(op.present));
      params(op.measure.params);
    }
    const out = new Map<string, { op: string; name: string }>();
    for (const e of exprs) {
      let refs: ReturnType<typeof refsOf>;
      try {
        refs = refsOf(e);
      } catch {
        continue;
      }
      for (const r of refs) if (r.op !== undefined && r.op !== op.id) out.set(`${r.op}.${r.name}`, { op: r.op, name: r.name });
    }
    return [...out.values()];
  }

  /** The last recorded value of opId.name: this run's other pieces first, then earlier runs of the same process. */
  private lastValue(run: Run, opId: string, name: string, notPiece?: number): { value: number; piece: number; runId: string; runName: string; at: number } | undefined {
    let best: { value: number; piece: number; runId: string; runName: string; at: number } | undefined;
    const consider = (r: Run) => {
      for (const t of r.pieces) {
        if (r.id === run.id && t.pieceNo === notPiece) continue;
        const rec = t.ops.find((x) => x.opId === opId);
        const v = rec?.values[name];
        if (rec === undefined || v === undefined) continue;
        const at = rec.finishedAt ?? rec.startedAt ?? r.updatedAt;
        if (!best || at > best.at) best = { value: v, piece: t.pieceNo, runId: r.id, runName: r.name, at };
      }
    };
    consider(run);
    if (best) return best;
    for (const r of this.list(50)) if (r.id !== run.id && r.processId === run.processId) consider(r);
    return best;
  }

  /**
   * What starting this step now assumes, in plain words: it's out of order, it was already done,
   * earlier steps on the piece aren't, the tool in the spindle isn't the one it expects, it reuses
   * values from another piece or run, a different setup was on the machine last, or its setup's
   * work origin isn't set.
   */
  private warningsSync(c: Ctx): string[] {
    const w: string[] = [];
    const run = c.run;
    const proc = c.proc;
    const n = c.trav.pieceNo;
    const name = (id: string) => {
      const o = proc.ops.find((x) => x.id === id);
      return o ? `${o.label} (${o.title})` : id;
    };
    const time = (t: number | undefined) => (t === undefined ? "" : ` at ${new Date(t).toTimeString().slice(0, 5)}`);
    const cur = run.cursor;
    const atCur = run.status === "active" && cur?.piece === n && cur.opId === c.op.id;
    if (cur && !atCur) w.push(`It isn't the run's next step (that's piece ${cur.piece} · ${name(cur.opId)}). The run goes back to its order after this.`);
    if (FINISHED.has(c.rec.status)) w.push(`It's already ${c.rec.status} on piece ${n}${time(c.rec.finishedAt)}. Running it again replaces its results.`);
    const idx = proc.ops.findIndex((o) => o.id === c.op.id);
    const undone = proc.ops.slice(0, idx).filter((o) => {
      const r = c.trav.ops.find((x) => x.opId === o.id);
      return r !== undefined && !FINISHED.has(r.status);
    });
    if (undone.length) w.push(`Earlier steps on piece ${n} aren't done: ${undone.slice(0, 3).map((o) => name(o.id)).join(", ")}${undone.length > 3 ? ` and ${undone.length - 3} more` : ""}.`);
    const st = this.deps.machine.lastStatus;
    for (const req of c.op.requires) {
      if (req.kind === "op_passed" && !undone.some((o) => o.id === req.op)) {
        const r = c.trav.ops.find((x) => x.opId === req.op);
        if (!(r && (r.status === "passed" || r.status === "overridden"))) w.push(`It's meant to run after ${name(req.op)} passes on piece ${n}.`);
      }
      if (req.kind === "tool") {
        const why = this.requirementFails(c, req, st);
        if (why) w.push(`${why}.`);
      }
    }
    for (const ref of this.refsUsed(c.op)) {
      if (c.trav.ops.find((x) => x.opId === ref.op)?.values[ref.name] !== undefined) continue;
      const last = this.lastValue(run, ref.op, ref.name, n);
      if (!last) continue; // a block: blockedSync says which step to run first
      const from = proc.ops.find((o) => o.id === ref.op);
      w.push(
        `It uses ${valueLabel(from, ref.name)} from ${name(ref.op)}, which piece ${n} doesn't have: it reuses ${fmtNum(last.value)} from piece ${last.piece}${last.runId !== run.id ? ` of "${last.runName}"` : ""}${time(last.at)}. That's only right if nothing has moved since.`,
      );
    }
    if (MACHINE_OPS.has(c.op.kind) && c.setup && this.lastMachineSetup && (this.lastMachineSetup.processId !== proc.id || this.lastMachineSetup.setupId !== c.setup.id)) {
      // in order, a finished step of this setup on this piece (mount, chuck) means it's been set up
      const mounted = proc.ops.slice(0, idx).some((o) => o.setupId === c.setup!.id && FINISHED.has(c.trav.ops.find((x) => x.opId === o.id)?.status ?? "pending"));
      if (!atCur || !mounted) w.push(`The last machine step was in ${this.lastMachineSetup.name}; this one is in ${c.setup.name}. Is that setup on the machine?`);
    }
    if (this.suctionOff(c)) w.push(`Suction is off, and ${c.setup?.name ?? "this setup"} is held on the vacuum bed. Turn it on before starting.`);
    const origin = this.originUnset.get(c.key);
    if (origin) w.push(origin);
    const notSet = c.op.kind === "cut" ? this.originNotSet(c, idx) : undefined;
    if (notSet && c.trav.keptOrigins?.[c.setup?.id ?? ""] !== notSet.key) w.push(notSet.text);
    // A cut's preflight warnings (a file that plunges onto the tool setter, a WCS it doesn't own) are acknowledged at Start.
    if (c.op.kind === "cut") for (const x of this.preflights.get(c.key)?.warnings ?? []) w.push(/[.!?]$/.test(x) ? x : `${x}.`);
    return w;
  }

  /** A step that has Will set its setup's work origin: which one, and the axes set since the step began. */
  private originNeed(c: Ctx): OriginNeed | undefined {
    if (!c.op.setsOrigin?.length || !c.setup) return undefined;
    const set = this.origins.setSince(c.setup.wcs, c.rec.startedAt ?? Date.now());
    return { wcs: c.setup.wcs, setupName: c.setup.name, axes: c.op.setsOrigin, set: c.op.setsOrigin.filter((a) => set.has(a)) };
  }

  /**
   * Before a cut: if the process sets its setup's origin in a step (a setsOrigin step, a probe that
   * zeroes it, an adjust), each of those axes must have been set since this setup began on this
   * piece. Otherwise the cut would run on an old zero (another board's, yesterday's).
   */
  private originNotSet(c: Ctx, idx: number): { text: string; key: string } | undefined {
    const setup = c.setup;
    if (!setup) return undefined;
    const own = c.proc.ops.filter((o) => o.setupId === setup.id);
    const axes = new Set<OriginAxis>();
    for (const o of own) {
      if (!opWritesWcs(o, setup.wcs, setup.wcs)) continue;
      for (const a of originAxesOf(o, setup.wcs)) axes.add(a);
    }
    if (axes.size === 0) return undefined;
    const began = own
      .filter((o) => o.id !== c.op.id && c.proc.ops.indexOf(o) < idx)
      .map((o) => c.trav.ops.find((r) => r.opId === o.id)?.startedAt)
      .filter((t): t is number => t !== undefined);
    const since = began.length ? Math.min(...began) : undefined;
    if (since === undefined) return undefined; // nothing of this setup has happened on this piece yet: the out-of-order warning covers it
    const set = this.origins.setSince(setup.wcs, since);
    const missing = [...axes].filter((a) => !set.has(a)).sort();
    if (missing.length === 0) return undefined;
    const last = this.origins.lastSet(setup.wcs);
    const when = (t: number | undefined) => (t === undefined ? "no record of being set" : `last set ${new Date(t).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}`);
    const groups = new Map<string, OriginAxis[]>();
    for (const a of missing) groups.set(when(last[a]), [...(groups.get(when(last[a])) ?? []), a]);
    const parts = [...groups].map(([w, as]) => `${as.map((a) => a.toUpperCase()).join(" and ")} ${w}`);
    return {
      text: `${workOriginName(setup.wcs)} (${setup.wcs}), the zero for ${setup.name}, hasn't been set on this piece: ${parts.join("; ")}. Set it before cutting, or this cut runs on that old zero.`,
      key: `${setup.wcs} ${missing.map((a) => `${a}@${last[a] ?? "never"}`).join(" ")}`,
    };
  }

  /** Will started (or moved to) this step with its warnings shown: remember the ones that would only repeat. */
  private accepted(c: Ctx): void {
    const notSet = c.op.kind === "cut" ? this.originNotSet(c, c.proc.ops.findIndex((o) => o.id === c.op.id)) : undefined;
    if (notSet && c.setup) c.trav.keptOrigins = { ...c.trav.keptOrigins, [c.setup.id]: notSet.key };
    if (this.suctionOff(c)) this.suctionOk = true;
  }

  /** What right after Start needs Will: a tool change the file or the probe plan makes itself. */
  private startNote(c: Ctx): string | undefined {
    const asks = this.asksFor(c);
    if (asks === undefined) return undefined;
    const cur = this.deps.machineState()?.tool?.tool ?? this.deps.machine.lastStatus?.tool?.number;
    return cur === asks ? `${asks > 0 && asks < 8888 ? `T${asks}` : toolWords(asks).replace(/^t/, "T")} stays in.` : `After Start, the machine stops and asks for ${toolWords(asks)}.`;
  }

  /** The tool a step changes to before it cuts or probes anything (undefined: it uses what's in). */
  private asksFor(c: Ctx): number | undefined {
    if (c.op.kind === "cut") return this.fileTools.get(this.fileToolKey(c));
    const plan = c.op.kind === "probe" ? c.op.plan : c.op.kind === "align" ? c.op.measure.plan : undefined;
    return plan ? firstToolChange(plan.steps.flatMap((s) => s.gcode)) : undefined;
  }

  private fileToolKey(c: Ctx): string {
    return `${c.run.processId}|${c.run.processVersion}|${c.op.id}`;
  }

  /** Read which tool a cut's file asks for first (the committed file never changes for a process version, so once). */
  private async checkFileTool(c: Ctx): Promise<void> {
    if (c.op.kind !== "cut" || this.fileTools.has(this.fileToolKey(c))) return;
    try {
      const text = (await this.fileBytes(c as Ctx & { op: CutOp })).toString("utf8");
      this.fileTools.set(this.fileToolKey(c), firstToolChange(text.split(/\r?\n/)));
    } catch {
      /* the preflight says why the file can't be read */
    }
  }

  /** A machine step on the vacuum bed, with the suction known to be off and nothing that turns it on. */
  private suctionOff(c: Ctx): boolean {
    if (!this.onVacuum(c)) return false;
    const a = this.deps.accessories?.state();
    if (a?.suction === true) this.suctionOk = false; // it's in use from here: say so if it goes off
    return a?.suction === false && a.autoVacuum !== true && !this.suctionOk;
  }

  private onVacuum(c: Ctx): boolean {
    return MACHINE_OPS.has(c.op.kind) && /vacuum|suction/i.test(c.setup?.fixtureId ?? "");
  }

  private async checkSuction(c: Ctx): Promise<void> {
    if (this.onVacuum(c)) await this.deps.accessories?.ask().catch(() => undefined);
  }

  /** The step waiting for Start is on the vacuum bed: ask the machine for the suction (it only reports it on request). */
  private askSuction(): void {
    if (!this.deps.accessories) return;
    for (const run of this.runs.values()) {
      if (run.status !== "active" || !run.cursor) continue;
      try {
        const c = this.ctx(run.id, run.cursor.piece, run.cursor.opId);
        if (["ready", "blocked"].includes(c.rec.status) && this.onVacuum(c)) return void this.checkSuction(c).then(() => this.scheduleRefresh());
      } catch {
        /* process missing */
      }
    }
  }

  /**
   * For a cut: is its setup's work origin set, and does its Z zero still match tools measured now?
   * (Reads it; the answer is kept for warningsSync.)
   */
  private async checkOrigin(c: Ctx): Promise<void> {
    if (c.op.kind !== "cut" || !c.setup) return;
    const o = await this.deps.readWcs(c.setup.wcs).catch(() => undefined);
    const shift = o && o.z !== 0 ? this.deps.wcsZShift?.(c.setup.wcs) : undefined;
    if (o && [o.x, o.y, o.z].every((v) => Math.abs(v) < 1e-6)) this.originUnset.set(c.key, `${workOriginName(c.setup.wcs)} (${c.setup.wcs}), the zero for ${c.setup.name}, isn't set: it reads 0.`);
    else if (shift !== undefined && Math.abs(shift) >= 0.05) this.originUnset.set(c.key, `${zRebasedText(c.setup.wcs, shift)}.`);
    else this.originUnset.delete(c.key);
  }

  /** A step as it would be started now, without adding a record to its piece. */
  private peek(runId: string, piece: number, opId: string): Ctx {
    const run = this.mustOpen(runId);
    const proc = this.processOf(run);
    const op = proc.ops.find((o) => o.id === opId);
    if (!op) throw new Error(`No op ${opId} in ${proc.name} v${proc.version}`);
    const trav = run.pieces.find((t) => t.pieceNo === piece);
    if (!trav) throw new Error(`No piece ${piece} in run ${run.name}`);
    if (trav.status === "scrapped") throw new Error(`Piece ${piece} is scrapped`);
    const rec = trav.ops.find((r) => r.opId === opId) ?? freshRecord(opId);
    const setup = op.setupId ? proc.setups.find((s) => s.id === op.setupId) : undefined;
    return { run, proc, op, trav, rec, setup, key: keyOf(runId, piece, opId) };
  }

  /** Put the current step back to pending if nothing has happened on it yet (moving elsewhere). */
  private leave(c: Ctx): void {
    if (!["ready", "blocked", "awaiting_human"].includes(c.rec.status)) return;
    c.rec.status = "pending";
    c.rec.startedAt = undefined;
    this.adjusts.delete(c.key);
    this.preflights.delete(c.key);
  }

  /** Make (piece, opId) the current step: any step, in or out of order; a finished or failed one starts over. */
  private async moveTo(run: Run, piece: number, opId: string, by: Actor): Promise<void> {
    const cur = run.cursor;
    if (cur && !(cur.piece === piece && cur.opId === opId)) {
      const cc = this.ctx(run.id, cur.piece, cur.opId);
      if (cc.rec.status === "running") throw new Error(`${cc.op.label} is running on piece ${cur.piece}; wait for it to finish (or stop it) first`);
      this.leave(cc);
    }
    if (run.status !== "active") {
      run.status = "active";
      this.log("run.started", { runId: run.id });
    }
    const c = this.ctx(run.id, piece, opId);
    if (FINISHED.has(c.rec.status) || c.rec.status === "failed") {
      this.log("run.op.rerun", this.tag(c, { previous: c.rec.status, values: c.rec.values }));
      const keep = { planIds: c.rec.planIds, offsetChanges: c.rec.offsetChanges };
      Object.assign(c.rec, freshRecord(opId), keep);
      this.preflights.delete(c.key);
      this.adjusts.delete(c.key);
    }
    if (c.trav.status === "done" || c.trav.status === "pending") c.trav.status = "in_progress";
    run.cursor = { piece, opId };
    this.log("run.op.moved", this.tag(c, { by, from: cur }));
    await this.arrive(run);
    this.touch(run);
  }

  private mustOpen(id: string): Run {
    const run = this.runs.get(id);
    if (!run) {
      const old = this.get(id);
      throw new Error(old ? `Run ${old.name} is ${old.status}` : `No run ${id}`);
    }
    return run;
  }

  private ctx(runId: string, piece: number, opId: string): Ctx {
    const run = this.mustOpen(runId);
    const proc = this.processOf(run);
    const op = proc.ops.find((o) => o.id === opId);
    if (!op) throw new Error(`No op ${opId} in ${proc.name} v${proc.version}`);
    const trav = run.pieces.find((t) => t.pieceNo === piece);
    if (!trav) throw new Error(`No piece ${piece} in run ${run.name}`);
    let rec = trav.ops.find((r) => r.opId === opId);
    if (!rec) {
      rec = freshRecord(opId);
      trav.ops.push(rec);
    }
    const setup = op.setupId ? proc.setups.find((s) => s.id === op.setupId) : undefined;
    return { run, proc, op, trav, rec, setup, key: keyOf(runId, piece, opId) };
  }

  private atCursor(runId: string, piece: number, opId: string): Ctx {
    const run = this.mustOpen(runId);
    if (run.status !== "active") throw new Error(`Run is ${run.status}; start or resume it first`);
    if (!run.cursor || run.cursor.piece !== piece || run.cursor.opId !== opId) {
      throw new Error(run.cursor ? `The run is on piece ${run.cursor.piece} · ${run.cursor.opId}, not piece ${piece} · ${opId}` : "The run has no current op");
    }
    return this.ctx(runId, piece, opId);
  }

  private awaiting(runId: string, piece: number, opId: string, kind: Op["kind"]): Ctx {
    const c = this.atCursor(runId, piece, opId);
    if (c.op.kind !== kind) throw new Error(`${c.op.label} is a ${c.op.kind} op, not ${kind}`);
    if (c.rec.status !== "awaiting_human") throw new Error(`${c.op.label} is ${c.rec.status}, not waiting for you`);
    return c;
  }

  private tag(c: Ctx, extra: Record<string, unknown>): Record<string, unknown> {
    return { runId: c.run.id, piece: c.trav.pieceNo, opId: c.op.id, ...extra };
  }

  private log(type: string, payload: unknown): void {
    this.deps.store.log("run", type, payload);
  }

  /** A toast; with a topic, it comes down when the run moves on (see touch). */
  notice(level: NoticeLevel, title: string, body: string | undefined, topic?: string): void {
    if (topic) this.topics.opened(topic);
    this.emit("notify", level, title, body, topic);
  }

  private touch(run: Run): void {
    run.updatedAt = Date.now();
    this.persist(run);
    this.emit("run", run);
    // the run moved on (a step started, finished or was skipped; the run ended): its toasts are about
    // a step that's behind it now
    const sig = stepSignature(run);
    if (this.stepSigs.get(run.id) !== sig) {
      this.stepSigs.set(run.id, sig);
      this.topics.resolve(runTopic(run.id));
    }
    this.refresh();
    if (this.followPending.has(run.id) && !this.busy(run)) {
      this.followPending.delete(run.id);
      void this.serial(run.id, () => this.followNow(run.id)).catch((e: unknown) => this.log("run.follow_failed", { runId: run.id, error: (e as Error).message }));
    }
  }

  private persist(run: Run): void {
    this.deps.store.db
      .prepare(
        `INSERT INTO runs (id, created, updated, status, part, json) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET updated=excluded.updated, status=excluded.status, json=excluded.json`,
      )
      .run(run.id, run.createdAt, run.updatedAt, run.status, run.partId ?? null, JSON.stringify(run));
  }

  private serial<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(id) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.catch(() => undefined);
    this.chains.set(id, tail);
    void tail.then(() => {
      if (this.chains.get(id) === tail) this.chains.delete(id);
    });
    return next;
  }

  /** Resolves when all queued work for a run is done (tests). */
  async idle(runId: string): Promise<void> {
    while (this.chains.has(runId)) await this.chains.get(runId);
  }
}

