import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import type {
  ApprovalMode,
  CapturedValue,
  ClassifiedPlan,
  ConnectionState,
  MachineStatus,
  PauseReason,
  Plan,
  PlanInput,
  PlanSource,
  PlanStep,
  SafetyConfig,
  SafetySnapshot,
  StepInput,
  StepVerdict,
  Vec3,
} from "@spindlemate/protocol";
import { confirmText, isReadOnlyCommand } from "@spindlemate/protocol";
import { matchRepeat, REPEATABLE } from "@spindlemate/safety";
import type { CommandSource } from "./driver.js";
import type { Store } from "./store.js";
import { OpenTopics, type NoticeEvents, type NoticeLevel } from "./notices.js";

/** The slice of MachineDriver the executor needs (lets tests script a driver). */
export interface PlanDriver {
  readonly connection: ConnectionState;
  lastStatus: MachineStatus | undefined;
  /** When the last status report arrived (ms epoch), for the "stale: last status Ns ago" message. */
  readonly statusAt: number | undefined;
  command(line: string, source: CommandSource, opts?: { expectReply?: boolean }): Promise<string[]>;
  realtime(action: "hold" | "resume" | "reset", source: CommandSource): void;
  abortJob(source?: CommandSource): Promise<void>;
  on(event: "status", fn: (s: MachineStatus) => void): unknown;
  on(event: "connection", fn: (c: ConnectionState) => void): unknown;
  on(event: "text", fn: (line: string) => void): unknown;
}

export interface Classifier {
  plan(snapshot: SafetySnapshot, steps: StepInput[], config: SafetyConfig): ClassifiedPlan;
  step(snapshot: SafetySnapshot, step: StepInput, config: SafetyConfig): StepVerdict;
  prompt(step: StepInput, verdict: StepVerdict, start: Vec3 | undefined): string;
}

export interface ProbeResult {
  x: number;
  y: number;
  z: number;
  success: boolean;
}

export interface PlanServiceDeps {
  driver: PlanDriver;
  store: Store;
  classifier: Classifier;
  safety: () => SafetyConfig;
  approvalMode: () => ApprovalMode;
  /** Fresh snapshot for classification (reads offsets/homed as needed). */
  snapshot: () => Promise<SafetySnapshot>;
  parseProbe: (line: string) => ProbeResult | undefined;
  /** Offsets of a WCS, for `wcs` captures. */
  readWcs?: (wcs: string) => Promise<Record<string, number> | undefined>;
  /** True when the server runs read-only: plans can be proposed (and shown) but never approved. */
  readOnly?: () => boolean;
  /** Max wait for Idle before/after a step (homing and long moves can take a while). */
  idleTimeoutMs?: number;
  /** How long a link drop during a played file may last before the plan pauses (default 2 min). */
  linkGraceMs?: number;
  /** How long a step that starts a file waits for it to begin (default 30 s). */
  jobStartTimeoutMs?: number;
  /** Status must report Idle this many consecutive polls after motion to count as settled. */
  settlePolls?: number;
}

export interface PlanEvents extends NoticeEvents {
  plan: [Plan];
}

/** A plan's toasts (paused, failed, ended unseen) share one topic. */
const planTopic = (id: string) => `plan:${id}`;

export interface SubmitOptions {
  mode?: ApprovalMode;
  conversationId?: string;
  /** Plan approval inherited (plan_and_chain follow-ups): start running immediately. */
  preApproved?: boolean;
}

const ACTIVE = new Set<Plan["status"]>(["running", "paused"]);
const FINAL = new Set<Plan["status"]>(["rejected", "done", "failed", "aborted", "declined"]);
/** A repeat must follow its original within this long. */
export const REPEAT_WINDOW_MS = 2 * 3_600_000;
/** Categories that never ask by themselves. */
const PLAIN = new Set<string>(["read", "z_up", "xy_at_clearance"]);
/** A proposal nobody approved in this long is withdrawn. */
export const PROPOSAL_TTL_MS = 2 * 3_600_000;

class Interrupt extends Error {
  constructor(readonly pause: PauseReason | undefined, readonly fail: string | undefined) {
    super(fail ?? pause?.kind ?? "interrupt");
  }
}

const sourceOf = (s: PlanSource): CommandSource => (s === "ui" ? "ui" : s);

/**
 * A step whose last line starts a file (`play`). Once the file is playing, the step only waits for
 * it to end, and the machine plays it on its own: a restart re-attaches instead of sending it again.
 */
export function playsFileLast(step: Pick<PlanStep, "gcode">): boolean {
  const lines = step.gcode.map((l) => l.trim()).filter((l) => l !== "");
  return lines.length > 0 && /^play\b/i.test(lines[lines.length - 1]!);
}

/**
 * A step that only reads (every finding is "read", or nothing but auto no-ops such as modal words or
 * accessory switches) may run while the link is stale; anything else moves or writes and must not
 * (brief section 8: no motion on stale state).
 */
export function isReadOnlyStep(v: StepVerdict): boolean {
  return v.categories.length > 0 ? v.categories.every((c) => c === "read") : v.verdict === "auto";
}
const dist = (a: Vec3, b: Vec3) => Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y), Math.abs(a.z - b.z));

/**
 * The Z1 reports Run, not Idle, for as long as the spindle turns, even with no motion queued
 * (2026-12-08: a plan step "M3 S6000" never finished, Run with F:0 for minutes). After M400 the
 * queue is empty, so Run with the spindle on, no feed, no file playing and the same position as
 * the last poll counts as settled.
 */
export function spindleOnlyRun(st: MachineStatus, prev: MachineStatus | undefined): boolean {
  if (st.state !== "Run" || st.progress !== undefined || prev === undefined) return false;
  if (!((st.spindle?.current ?? 0) > 0) || (st.feed?.current ?? 0) !== 0) return false;
  return dist(st.mpos, prev.mpos) < 0.0005;
}

/** The head is somewhere else than in the last report. */
const moved = (st: MachineStatus, prev: MachineStatus | undefined): boolean => prev !== undefined && dist(st.mpos, prev.mpos) >= 0.0005;

/**
 * Runs plans step by step through the driver, gated by the deterministic classifier.
 * One active plan at a time. Pauses on confirm steps, alarms, probe failure, position
 * deviation, link loss and feed hold. Everything is persisted and logged.
 */
/**
 * Where a plan active at a restart resumes, as the pause it comes back with; undefined when every
 * step had finished. A pause from before the restart is kept unless its step had started (feed hold,
 * alarm or link loss mid-step): that step is only known to have partly run.
 */
export function restartPause(plan: Plan): PauseReason | undefined {
  let i = plan.current ?? 0;
  let step = plan.steps[i];
  const midStep = step !== undefined && step.startedAt !== undefined && step.finishedAt === undefined;
  if (midStep && step) {
    return { kind: "restarted", step: i, partial: true, message: `The server restarted during step ${i + 1} (${step.description}). What it had sent may have run. Run the step again from its start, skip it, or cancel the plan.` };
  }
  if (plan.status === "paused" && plan.pause) return plan.pause;
  while (step && (step.status === "done" || step.status === "skipped")) step = plan.steps[++i];
  if (!step) return undefined;
  return { kind: "restarted", step: i, partial: false, message: `The server restarted before step ${i + 1} (${step.description}). Continue to run it.` };
}

/** After Continue from a feed hold, how long a status may still say Hold before it counts as a new hold. */
const HOLD_GRACE_MS = 3000;

export class PlanService extends EventEmitter<PlanEvents> {
  private plans = new Map<string, Plan>();
  private topics = new OpenTopics((t) => this.emit("resolved", t));
  /** When the machine last reported Alarm (a clean repeat needs none since its original). */
  private lastAlarmAt: number | undefined;
  private confirmed = new Map<string, Set<number>>();
  private running: string | undefined;
  private wake: (() => void) | undefined;
  private stopRequested = false;
  /** Set by Continue with skip on a "restarted" pause. */
  private skipRestarted = false;
  private stepText: string[] | undefined;
  private save: Database.Statement;

  constructor(private deps: PlanServiceDeps) {
    super();
    const db = deps.store.db;
    db.exec(`CREATE TABLE IF NOT EXISTS plans (
      id TEXT PRIMARY KEY, created INTEGER NOT NULL, updated INTEGER NOT NULL,
      source TEXT NOT NULL, status TEXT NOT NULL, conversation TEXT, json TEXT NOT NULL
    ); CREATE INDEX IF NOT EXISTS plans_created ON plans(created);`);
    this.save = db.prepare(
      `INSERT INTO plans (id, created, updated, source, status, conversation, json) VALUES (@id, @createdAt, @updatedAt, @source, @status, @conversationId, @json)
       ON CONFLICT(id) DO UPDATE SET updated=excluded.updated, status=excluded.status, json=excluded.json`,
    );
    this.restore();
    deps.driver.on("connection", (c) => this.onConnection(c));
    deps.driver.on("status", (s) => this.onStatus(s));
    deps.driver.on("text", (l) => this.stepText?.push(l));
    setInterval(() => this.expireProposals(), 5 * 60_000).unref?.();
  }

  /** The running or paused plan, if any. Manual actions are refused while this is set. */
  get active(): Plan | undefined {
    return this.running ? this.plans.get(this.running) : undefined;
  }
  /**
   * The running plan's step only waits for a file the machine is playing (see playsFileLast). The
   * server can stop then: after a restart the plan re-attaches to the file and watches it end.
   */
  get watchingFile(): boolean {
    const plan = this.active;
    if (plan?.status !== "running" || plan.current === undefined) return false;
    const step = plan.steps[plan.current];
    return step !== undefined && step.status === "running" && step.startedAt !== undefined && playsFileLast(step) && this.deps.driver.lastStatus?.progress !== undefined;
  }


  get(id: string): Plan | undefined {
    return this.plans.get(id) ?? this.load(id);
  }

  /** Recent plans, newest first. */
  list(limit = 20): Plan[] {
    const rows = this.deps.store.db.prepare("SELECT json FROM plans ORDER BY created DESC LIMIT ?").all(limit) as { json: string }[];
    return rows.map((r) => this.plans.get((JSON.parse(r.json) as Plan).id) ?? (JSON.parse(r.json) as Plan));
  }

  /** Plans waiting on Will (proposed or paused). */
  pending(): Plan[] {
    return [...this.plans.values()].filter((p) => p.status === "proposed" || p.status === "paused");
  }

  /**
   * Classify and register a plan. Blocked plans come back `rejected` with reasons in `message`
   * and are never shown for approval. Otherwise `proposed` (or running, if preApproved).
   */
  async submit(input: PlanInput, source: PlanSource, opts: SubmitOptions = {}): Promise<Plan> {
    this.expireProposals();
    const config = this.deps.safety();
    const snap = await this.deps.snapshot();
    const steps = input.steps.map((s) => ({ ...s, gcode: s.gcode.map((l) => l.trim()).filter((l) => l.length > 0) }));
    const classified = this.deps.classifier.plan(snap, steps, config);
    const now = Date.now();
    const plan: Plan = {
      id: randomUUID(),
      source,
      conversationId: opts.conversationId,
      title: input.title,
      summary: input.summary,
      mode: opts.mode ?? this.deps.approvalMode(),
      status: "proposed",
      steps: steps.map((s, i) => {
        const verdict = classified.steps[i] ?? { verdict: "blocked", categories: ["unknown"], reasons: ["Not classified"], predictedEnd: undefined };
        return {
          ...s,
          index: i,
          verdict,
          status: "pending",
          output: [],
          captured: undefined,
          error: undefined,
          startedAt: undefined,
          finishedAt: undefined,
        } satisfies PlanStep;
      }),
      current: undefined,
      pause: undefined,
      results: {},
      createdAt: now,
      updatedAt: now,
      message: undefined,
      ...(input.forOp ? { forOp: input.forOp } : {}),
    };
    const first = plan.steps[0];
    if (first && first.verdict.verdict === "confirm") first.checkerPrompt = this.deps.classifier.prompt(first, first.verdict, snap.mpos);
    if (steps.length === 0) {
      plan.status = "rejected";
      plan.message = "Plan has no steps";
    }
    const blocked = plan.steps.filter((s) => s.verdict.verdict === "blocked");
    if (blocked.length > 0) {
      plan.status = "rejected";
      plan.message = blocked.map((s) => `Step ${s.index + 1} (${s.description}): ${s.verdict.reasons.join("; ")}`).join("\n");
    }
    if (plan.status === "proposed" && input.repeatOf) plan.repeat = this.checkRepeat(plan, input.repeatOf, snap, config.repeats ?? "fewer_stops", input.autoStart === true);
    this.plans.set(plan.id, plan);
    this.deps.store.log(source, "plan.submitted", { id: plan.id, title: plan.title, status: plan.status, message: plan.message, steps: plan.steps.map((s) => ({ d: s.description, g: s.gcode, v: s.verdict.verdict })) });
    this.update(plan);
    // Reads only (status, offsets, diagnose, SD listings and file contents): nothing to approve.
    const readsOnly = plan.steps.length > 0 && plan.steps.every((s) => s.verdict.verdict === "auto" && s.gcode.length > 0 && s.gcode.every((l) => isReadOnlyCommand(l)));
    const autoStart = plan.repeat?.verified === true && plan.repeat.autoStarted;
    if (plan.status === "proposed" && (opts.preApproved || readsOnly || autoStart) && !this.running) await this.approve(plan.id, source);
    return plan;
  }

  /**
   * Earned trust, layer 2 and 3: is this plan a clean repeat of `ofId`? The copilot only claims it;
   * this checks the earlier plan finished cleanly and recently, nothing alarmed since, the machine
   * (tool, tool length, work origin) is as it was, and the G-code matches within small limits.
   */
  private checkRepeat(plan: Plan, ofId: string, snap: SafetySnapshot, setting: "ask" | "fewer_stops" | "run_when_asked", askedToStart: boolean): Plan["repeat"] {
    const no = (reason: string): Plan["repeat"] => ({ verified: false, of: ofId, reason });
    if (setting === "ask") return no("Settings ask every time");
    const prev = this.get(ofId);
    if (!prev) return no("no such plan");
    if (prev.status !== "done") return no(`the earlier plan ${prev.status === "failed" ? "failed" : `is ${prev.status}`}`);
    if (Date.now() - prev.updatedAt > REPEAT_WINDOW_MS) return no(`the earlier plan ended more than ${REPEAT_WINDOW_MS / 3_600_000} h ago`);
    if (this.lastAlarmAt !== undefined && this.lastAlarmAt >= prev.updatedAt) return no("the machine alarmed since the earlier plan");
    const w = prev.ranWith;
    if (!w) return no("the earlier plan didn't record the machine it ran with");
    if (w.tool !== snap.tool) return no(`the tool changed (T${w.tool ?? "?"} then, T${snap.tool ?? "?"} now)`);
    if (Math.abs(w.toolOffsetZ - snap.toolOffsetZ) > 0.005) return no("the tool length changed");
    if (w.activeWcs !== snap.activeWcs) return no(`the work origin changed (${w.activeWcs} then, ${snap.activeWcs} now)`);
    const off = snap.wcsOffsets[snap.activeWcs];
    if (!w.wcsOffset || !off || Math.abs(w.wcsOffset.x - off.x) > 0.005 || Math.abs(w.wcsOffset.y - off.y) > 0.005 || Math.abs(w.wcsOffset.z - off.z) > 0.005) return no(`${snap.activeWcs} moved since the earlier plan`);
    const m = matchRepeat(prev.steps, plan.steps);
    if (!m.ok) return no(m.reason);
    const cleanRuns = (prev.repeat?.verified ? prev.repeat.cleanRuns : 0) + 1;
    const trusted = m.trusted.flatMap((t, i) => (t ? [i] : []));
    for (const i of trusted) plan.steps[i]!.trusted = true;
    const autoStarted = askedToStart && setting === "run_when_asked" && cleanRuns >= 2 && plan.steps.every((s) => s.verdict.verdict === "auto" || s.trusted === true) && plan.steps.every((s) => s.waitFor === undefined);
    return { verified: true, of: ofId, cleanRuns, changes: m.changes, trusted, autoStarted };
  }

  /** Will approves a proposed plan: it starts running. */
  async approve(id: string, by: PlanSource = "ui", opts: { confirmFirst?: boolean } = {}): Promise<Plan> {
    const plan = this.must(id);
    if (plan.status !== "proposed") throw new Error(`Plan is ${plan.status}, not proposed`);
    if (this.running) throw new Error("Another plan is active; stop or finish it first");
    if (this.deps.readOnly?.()) throw new Error("Server is in read-only mode (READ_ONLY=1): plans can't run");
    plan.status = "running";
    this.running = plan.id;
    this.stopRequested = false;
    const snap = await this.deps.snapshot().catch(() => undefined);
    if (snap) plan.ranWith = { tool: snap.tool, toolOffsetZ: snap.toolOffsetZ, activeWcs: snap.activeWcs, wcsOffset: snap.wcsOffsets[snap.activeWcs] };
    // Run on the card shows step 1's question beside it, so pressing Run answers it: no second
    // click before anything has happened. Later questions still pause (the machine has moved by then).
    // Approving answers the first step's question, but not a step that waits for Will to do something.
    this.confirmed.set(plan.id, new Set(opts.confirmFirst && plan.steps[0]?.waitFor === undefined ? [0] : []));
    this.deps.store.log(by, "plan.approved", opts.confirmFirst ? { id, confirmedFirst: true } : { id });
    this.update(plan);
    void this.loop(plan);
    return plan;
  }

  /**
   * Withdraw proposals nobody approved within `PROPOSAL_TTL_MS`: the machine has usually moved on, so
   * an old plan's steps are no longer the right ones. Runs on each submit and when plans are listed.
   */
  expireProposals(now = Date.now()): void {
    for (const plan of this.plans.values()) {
      if (plan.status !== "proposed" || now - plan.createdAt < PROPOSAL_TTL_MS) continue;
      plan.status = "declined";
      plan.message = `Withdrawn: not approved within ${PROPOSAL_TTL_MS / 3_600_000} h. Ask for it again if it's still wanted.`;
      this.deps.store.log("server", "plan.expired", { id: plan.id });
      this.update(plan);
    }
  }

  decline(id: string, by: PlanSource = "ui"): Plan {
    const plan = this.must(id);
    if (plan.status !== "proposed") throw new Error(`Plan is ${plan.status}, not proposed`);
    plan.status = "declined";
    this.deps.store.log(by, "plan.declined", { id });
    this.update(plan);
    return plan;
  }

  /**
   * Continue a paused plan: confirms the waiting step, or resumes after hold/alarm/deviation once
   * cleared. After a restart cut a step short, Continue runs that step again from its start, and
   * `skip` goes on from the next step instead.
   */
  continue(id: string, by: PlanSource = "ui", opts: { skip?: boolean } = {}): Plan {
    const plan = this.must(id);
    if (plan.status !== "paused" || !plan.pause) throw new Error(`Plan is ${plan.status}, not paused`);
    const pause = plan.pause;
    if (opts.skip && !(pause.kind === "restarted" && pause.partial)) throw new Error("Only a step the server restart interrupted can be skipped");
    if (pause.kind === "confirm") this.confirmed.get(id)?.add(pause.step);
    if (pause.kind === "restarted") {
      this.skipRestarted = opts.skip === true;
      // "Run step N again": the step had passed its question before it started, and this is the answer.
      if (pause.partial && !opts.skip) this.confirmed.get(id)?.add(pause.step);
    }
    if (pause.kind === "hold") {
      // The next status reports can still say Hold while the resume lands: don't take that for a new hold.
      this.holdGraceUntil = Date.now() + HOLD_GRACE_MS;
      try {
        this.deps.driver.realtime("resume", sourceOf(plan.source));
      } catch {
        /* link down; loop will notice */
      }
    }
    this.deps.store.log(by, "plan.continued", opts.skip ? { id, pause, skip: true } : { id, pause });
    plan.status = "running";
    plan.pause = undefined;
    this.update(plan);
    this.wake?.();
    return plan;
  }

  /** Big red button: feed hold, soft reset, abort any job; plan aborted. Works with or without a plan. */
  async stop(by: PlanSource = "ui"): Promise<void> {
    this.stopRequested = true;
    const src = sourceOf(by);
    const st = this.deps.driver.lastStatus?.state;
    try {
      this.deps.driver.realtime("hold", src);
    } catch {
      /* not connected */
    }
    try {
      if (st === "Run" && this.deps.driver.lastStatus?.progress) await this.deps.driver.abortJob(src);
    } catch {
      /* ignore */
    }
    try {
      this.deps.driver.realtime("reset", src);
    } catch {
      /* not connected */
    }
    const plan = this.active;
    this.deps.store.log(by, "plan.stop", { id: plan?.id });
    if (plan) {
      this.finish(plan, "aborted", "Stopped");
      this.wake?.();
    }
  }

  /**
   * Will said no at a confirm prompt (machine is idle between steps): end the plan without
   * touching the machine. Anything else falls through to stop().
   */
  async cancel(id: string, by: PlanSource = "ui"): Promise<void> {
    const plan = this.must(id);
    // Nothing is moving at a confirm prompt, or after a restart (this server sent nothing since).
    if (plan.status === "paused" && (plan.pause?.kind === "confirm" || plan.pause?.kind === "restarted") && this.running === plan.id) {
      this.deps.store.log(by, "plan.cancelled", { id, step: plan.pause.step });
      this.finish(plan, "aborted", `Cancelled at step ${plan.pause.step + 1}`);
      this.wake?.();
      return;
    }
    if (plan.status === "proposed") {
      this.decline(id, by);
      return;
    }
    await this.stop(by);
  }

  /** Resolves when the plan reaches a final status or pauses (for MCP await). */
  waitForChange(id: string, timeoutMs: number): Promise<Plan> {
    const plan = this.must(id);
    const startStatus = plan.status;
    const startStep = plan.current;
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(t);
        this.off("plan", on);
        resolve(this.must(id));
      };
      const on = (p: Plan) => {
        if (p.id === id && (p.status !== startStatus || p.current !== startStep || FINAL.has(p.status))) done();
      };
      const t = setTimeout(done, timeoutMs);
      this.on("plan", on);
    });
  }

  // ---------- execution ----------

  private async loop(plan: Plan, from = 0): Promise<void> {
    try {
      for (let i = from; i < plan.steps.length; i++) {
        const step = plan.steps[i]!;
        plan.current = i;
        this.update(plan);
        await this.runStep(plan, step);
      }
      this.finish(plan, "done", undefined);
      this.notice("success", `Plan finished: ${plan.title}`, undefined);
    } catch (e) {
      if (plan.status === "aborted") return;
      const msg = e instanceof Error ? e.message : String(e);
      this.finish(plan, "failed", msg);
      this.notice("error", `Plan failed: ${plan.title}`, msg, planTopic(plan.id));
    }
  }

  private async runStep(plan: Plan, step: PlanStep): Promise<void> {
    const src = sourceOf(plan.source);
    for (;;) {
      this.checkStop(plan);
      try {
        this.checkStale(step, step.verdict);
        await this.waitIdle(plan, step, true);
        // Re-classify against the live machine right before running.
        const snap = await this.deps.snapshot();
        const live = this.deps.classifier.step(snap, step, this.deps.safety());
        step.verdict = live;
        if (live.verdict === "blocked") throw new Error(`Step ${step.index + 1} blocked: ${live.reasons.join("; ")}`);
        this.checkStale(step, live);
        // A verified repeat's step stops asking while the live verdict asks only for repeatable reasons
        // and nothing alarmed since the plan was proposed.
        const trustedNow = step.trusted === true && live.verdict === "confirm" && live.categories.every((c) => REPEATABLE.has(c) || PLAIN.has(c)) && (this.lastAlarmAt === undefined || this.lastAlarmAt < plan.createdAt);
        const needsConfirm = step.waitFor !== undefined || (live.verdict === "confirm" && !trustedNow) || plan.mode === "per_step";
        if (needsConfirm && !this.confirmed.get(plan.id)?.has(step.index)) {
          step.status = "awaiting_confirm";
          // The checker's words always lead; the proposer's own question can't replace them (2026-12-03:
          // "Probe down up to 10 mm?" was shown for a step that probed 11.5 mm up).
          if (live.verdict === "confirm") step.checkerPrompt = this.deps.classifier.prompt(step, live, snap.mpos);
          const asked = confirmText(live.verdict === "confirm" ? step.checkerPrompt : undefined, step.confirmPrompt, `${step.description}. Continue?`);
          const prompt = step.waitFor !== undefined ? (live.verdict === "confirm" ? `${step.waitFor}\n\n${step.checkerPrompt ?? ""}`.trim() : step.waitFor) : asked;
          await this.pauseFor(plan, { kind: "confirm", step: step.index, prompt });
          continue; // re-check from the top (state may have changed while waiting)
        }
        await this.execute(plan, step, src, snap.mpos);
        return;
      } catch (e) {
        if (!(e instanceof Interrupt)) throw e;
        if (e.fail) throw new Error(e.fail);
        if (e.pause) {
          step.status = "pending";
          await this.pauseFor(plan, e.pause);
          // After continue: if the step had started, do not re-send it blindly; re-run only if it never started.
          if (step.startedAt !== undefined && step.finishedAt === undefined) {
            throw new Error(`Step ${step.index + 1} was interrupted mid-way; plan stopped so nothing repeats unexpectedly`);
          }
        }
      }
    }
  }

  private async execute(plan: Plan, step: PlanStep, src: CommandSource, start: Vec3 | undefined): Promise<void> {
    step.status = "running";
    step.startedAt = Date.now();
    step.output = [];
    this.update(plan);
    this.deps.store.log(plan.source, "plan.step.start", { id: plan.id, step: step.index, gcode: step.gcode, verdict: step.verdict.verdict });
    this.stepText = step.output;
    try {
      for (const line of step.gcode) {
        this.checkStop(plan);
        const reply = await this.deps.driver.command(line, src);
        const err = reply.find((l) => /^(error|alarm|!!)/i.test(l));
        if (err && /alarm/i.test(err)) {
          const probe = step.verdict.categories.includes("probe");
          throw new Interrupt({ kind: probe ? "probe_failed" : "alarm", step: step.index, message: err }, undefined);
        }
        if (err) throw new Error(`Machine rejected "${line}": ${err}`);
      }
      // Wait for queued motion (or a file it started) to finish, then for the controller to report
      // Idle. Only pure reads skip this: a step's categories can be empty for a move or a `play`.
      if (!step.gcode.every((l) => isReadOnlyCommand(l))) {
        await this.deps.driver.command("M400", src);
        if (step.verdict.categories.includes("job_start") || step.gcode.some((l) => /^play\b/i.test(l.trim()))) await this.waitJobStart(plan, step);
        await this.waitIdleThroughHolds(plan, step);
      }
    } finally {
      this.stepText = undefined;
    }
    // Probe failure is reported via alarm (caught in waitIdle) or a PRB line with success 0.
    const probes = step.output.map((l) => this.deps.parseProbe(l)).filter((p): p is ProbeResult => p !== undefined);
    const lastProbe = probes[probes.length - 1];
    if (step.verdict.categories.includes("probe") && lastProbe && !lastProbe.success) {
      throw new Interrupt({ kind: "probe_failed", step: step.index, message: "The probe didn't touch anything within its travel" }, undefined);
    }
    step.captured = await this.capture(plan, step, lastProbe);
    if (step.captured) plan.results[step.captured.name] = step.captured;
    // Deviation check (skip when the end is not predictable, e.g. probes).
    const pred = step.verdict.predictedEnd;
    const now = this.deps.driver.lastStatus?.mpos;
    if (pred && now && !step.verdict.categories.includes("probe")) {
      const d = dist(pred, now);
      if (d > this.deps.safety().positionTolerance) {
        step.status = "failed";
        step.finishedAt = Date.now();
        throw new Interrupt(
          { kind: "deviation", step: step.index, message: `The machine ended ${d.toFixed(3)} mm from where this step should leave it: it is at machine X ${now.x.toFixed(3)} Y ${now.y.toFixed(3)} Z ${now.z.toFixed(3)}, expected machine X ${pred.x.toFixed(3)} Y ${pred.y.toFixed(3)} Z ${pred.z.toFixed(3)}. Check nothing slipped or was bumped before going on` },
          undefined,
        );
      }
    }
    void start;
    step.status = "done";
    step.finishedAt = Date.now();
    this.deps.store.log(plan.source, "plan.step.done", { id: plan.id, step: step.index, output: step.output.slice(-20), captured: step.captured });
    if (step.captured) this.deps.store.log(plan.source, "capture", { plan: plan.id, ...step.captured });
    this.update(plan);
  }

  private async capture(plan: Plan, step: PlanStep, probe: ProbeResult | undefined): Promise<CapturedValue | undefined> {
    const spec = step.capture;
    if (!spec) return undefined;
    const at = Date.now();
    if (spec.kind === "probe") {
      if (!probe) throw new Error(`Step ${step.index + 1}: expected a probe result to capture "${spec.name}", got none`);
      return { name: spec.name, value: probe[spec.axis], at };
    }
    if (spec.kind === "position") {
      const st = this.deps.driver.lastStatus;
      const v = spec.frame === "machine" ? st?.mpos : st?.wpos;
      if (!v) throw new Error(`Step ${step.index + 1}: no position to capture`);
      return { name: spec.name, value: { x: v.x, y: v.y, z: v.z }, at };
    }
    const w = await this.deps.readWcs?.(spec.wcs);
    if (!w) throw new Error(`Step ${step.index + 1}: could not read ${spec.wcs}`);
    void plan;
    return { name: spec.name, value: w, at };
  }

  /**
   * A step that starts a file (`play`): the machine can still report Idle for a moment before the
   * file begins, which would end the step at once. Wait until the status shows the file playing
   * (P: field) or the machine busy, so the step ends when the job does. An alarm or hold here is
   * left to waitIdle, which turns it into a pause.
   */
  private async waitJobStart(plan: Plan, step: PlanStep): Promise<void> {
    const end = Date.now() + (this.deps.jobStartTimeoutMs ?? 30_000);
    for (;;) {
      this.checkStop(plan);
      // The play was sent; a link drop now is waitIdleThroughHolds' to handle (it keeps watching).
      const c = this.deps.driver.connection;
      if (c !== "connected" && c !== "stale") return;
      const st = this.deps.driver.lastStatus;
      if (st && (st.progress !== undefined || st.state !== "Idle")) return;
      if (Date.now() > end) throw new Error(`Step ${step.index + 1}: the file didn't start within ${Math.round((this.deps.jobStartTimeoutMs ?? 30_000) / 1000)} s (the machine stayed Idle)`);
      await this.nextStatus();
    }
  }

  /** Wait until the machine is Idle; turn alarms, holds and link loss into pauses. `beforeStep`: also refuse a stale link for motion steps. */
  private async waitIdle(plan: Plan, step: PlanStep, beforeStep = false): Promise<void> {
    const timeout = this.deps.idleTimeoutMs ?? 180_000;
    const need = this.deps.settlePolls ?? 2;
    let end = Date.now() + timeout;
    let idleCount = 0;
    let lastSeen: MachineStatus | undefined;
    let prevSeen: MachineStatus | undefined;
    for (;;) {
      this.checkStop(plan);
      this.checkLink(step);
      if (beforeStep) this.checkStale(step, step.verdict);
      const st = this.deps.driver.lastStatus;
      if (st && st !== lastSeen) {
        lastSeen = st;
        if (st.state === "Alarm") {
          const msg = st.haltReason !== undefined ? `Alarm ${st.haltReason}` : "Alarm";
          const probe = step.verdict.categories.includes("probe");
          throw new Interrupt({ kind: probe ? "probe_failed" : "alarm", step: step.index, message: msg }, undefined);
        }
        if (st.state !== "Hold") this.holdGraceUntil = 0;
        else if (Date.now() >= this.holdGraceUntil) throw new Interrupt({ kind: "hold", step: step.index, message: "The machine is in feed hold" }, undefined);
        // A file playing (status P: field) is busy even when the status flickers to Idle between
        // moves, and it can take far longer than the timeout; so can a manual tool change (M6),
        // which waits for the person to swap the tool and press Continue.
        const playing = st.progress !== undefined;
        // So can one line that moves for minutes by itself (M495 probing a levelling grid): the
        // timeout counts from the last time the head moved.
        if (st.state === "Tool" || playing || (st.state === "Run" && moved(st, prevSeen))) end = Date.now() + timeout;
        const settled = (st.state === "Idle" || spindleOnlyRun(st, prevSeen)) && !playing;
        idleCount = settled ? idleCount + 1 : 0;
        prevSeen = st;
        if (idleCount >= need) return;
      }
      if (Date.now() > end) throw new Error(`Timed out waiting for Idle: nothing moved for ${Math.round(timeout / 1000)} s (state ${st?.state ?? "unknown"})`);
      await this.nextStatus();
    }
  }

  /**
   * Mid-step: a feed hold pauses the plan; on continue the motion resumes and we keep waiting.
   * A file plays on the machine whether or not we can see it, so a link drop during a `play` step
   * (2026-12-03 16:46: the dish cut ran on for 52 min while the plan said it failed) waits for the
   * link to come back and keeps watching; only a long outage pauses, and Continue then re-attaches.
   */
  private async waitIdleThroughHolds(plan: Plan, step: PlanStep): Promise<void> {
    const playing = step.gcode.some((l) => /^play\b/i.test(l.trim()));
    for (;;) {
      try {
        await this.waitIdle(plan, step);
        return;
      } catch (e) {
        if (!(e instanceof Interrupt)) throw e;
        if (playing && e.pause?.kind === "link_lost") {
          if (await this.linkBack(plan, this.deps.linkGraceMs ?? 120_000)) continue;
          await this.pauseFor(plan, { ...e.pause, message: `${e.pause.message}, while the file played. The machine keeps playing it. When the link is back the plan keeps watching; if the job ended meanwhile, check the part, then Continue goes on from the next step.` });
          step.status = "running";
          this.update(plan);
          continue;
        }
        if (e.pause?.kind !== "hold") throw e;
        await this.pauseFor(plan, e.pause);
        step.status = "running";
        this.update(plan);
      }
    }
  }

  /** Wait up to `ms` for the machine link to come back (connected or merely stale). */
  private async linkBack(plan: Plan, ms: number): Promise<boolean> {
    const end = Date.now() + ms;
    for (;;) {
      this.checkStop(plan);
      const c = this.deps.driver.connection;
      if (c === "connected" || c === "stale") return true;
      if (Date.now() > end) return false;
      await this.nextStatus();
    }
  }

  private checkStop(plan: Plan): void {
    if (this.stopRequested || this.running !== plan.id) throw new Interrupt(undefined, "Stopped");
  }

  private checkLink(step: PlanStep): void {
    const c = this.deps.driver.connection;
    if (c !== "connected" && c !== "stale") throw new Interrupt({ kind: "link_lost", step: step.index, message: `Lost the connection to the machine (${c})` }, undefined);
  }

  /** Before a step starts: a stale link pauses motion steps (link_lost); read-only steps may still run. */
  private checkStale(step: PlanStep, verdict: StepVerdict): void {
    if (this.deps.driver.connection !== "stale" || isReadOnlyStep(verdict)) return;
    const at = this.deps.driver.statusAt;
    const age = at === undefined ? "no status received" : `last status ${((Date.now() - at) / 1000).toFixed(1)}s ago`;
    throw new Interrupt({ kind: "link_lost", step: step.index, message: `The machine stopped reporting (${age}); nothing moves until it reports again` }, undefined);
  }

  private pauseFor(plan: Plan, pause: PauseReason): Promise<void> {
    plan.status = "paused";
    plan.pause = pause;
    this.deps.store.log(plan.source, "plan.paused", { id: plan.id, pause });
    this.update(plan);
    if (pause.kind !== "confirm") this.notice("warning", `Plan paused: ${plan.title}`, pause.message, planTopic(plan.id));
    return this.waitWake(plan);
  }

  /** Resolves on Continue (wake); throws if the plan was stopped or cancelled meanwhile. */
  private waitWake(plan: Plan): Promise<void> {
    return new Promise<void>((resolve) => {
      this.wake = () => {
        this.wake = undefined;
        resolve();
      };
    }).then(() => this.checkStop(plan));
  }

  // ---------- restart ----------

  /**
   * Plans active when the server stopped come back as they were: proposed plans wait for approval,
   * and the running or paused plan comes back paused, never moving the machine on its own. A pause
   * from before the restart (a confirm question, an alarm before a step) is kept. Otherwise it
   * pauses as "restarted" at the step it had reached; if that step had started, Continue runs it
   * again from its start and Skip goes on from the next step.
   */
  private restore(): void {
    const rows = this.deps.store.db.prepare("SELECT json FROM plans WHERE status IN ('running','paused','proposed') ORDER BY updated DESC").all() as { json: string }[];
    let active: Plan | undefined;
    for (const r of rows) {
      const p = JSON.parse(r.json) as Plan;
      if (p.status === "proposed") {
        this.plans.set(p.id, p);
        continue;
      }
      if (active) {
        // Only one plan can be active; an older one left over is not resumable.
        p.status = "failed";
        p.message = "Server restarted while another plan was active";
        p.pause = undefined;
        this.persist(p);
        continue;
      }
      active = p;
    }
    if (!active) return;
    const plan = active;
    const pause = restartPause(plan);
    this.plans.set(plan.id, plan);
    if (!pause) {
      // Every step had finished: it only missed being marked done.
      this.finish(plan, "done", undefined);
      return;
    }
    const step = plan.steps[pause.step];
    if (pause.kind === "restarted" && pause.partial && step && playsFileLast(step)) {
      // The step had sent its file, which plays on without the server: watch it end, don't send it again.
      plan.status = "running";
      plan.pause = undefined;
      plan.current = pause.step;
      step.status = "running";
      step.error = undefined;
      this.running = plan.id;
      this.stopRequested = false;
      this.confirmed.set(plan.id, new Set());
      this.deps.store.log("server", "plan.restored", { id: plan.id, reattach: pause.step });
      this.update(plan);
      void this.reattachFile(plan, step);
      return;
    }
    if (pause.kind === "restarted" && step) {
      step.status = "pending";
      if (pause.partial) step.error = "Interrupted by a server restart";
    }
    plan.status = "paused";
    plan.pause = pause;
    plan.current = pause.step;
    this.running = plan.id;
    this.stopRequested = false;
    this.confirmed.set(plan.id, new Set());
    this.deps.store.log("server", "plan.restored", { id: plan.id, pause });
    this.update(plan);
    void this.resumeRestored(plan);
  }

  /**
   * After a restart, a step whose file was playing: wait for the machine to report, watch the file
   * to its end if it still plays, then pause before the next step (a restored plan never moves the
   * machine on its own). A file that already ended is reported as unseen, for Will to check the part.
   */
  private async reattachFile(plan: Plan, step: PlanStep): Promise<void> {
    const n = step.index + 1;
    try {
      const first = await this.statusAfterRestart(plan);
      if (first.state === "Alarm") throw new Error(`Step ${n}: the machine is in alarm${first.haltReason !== undefined ? ` ${first.haltReason}` : ""}; its file stopped while the server was restarting`);
      const seen = first.progress !== undefined || first.state !== "Idle";
      if (seen) await this.waitIdleThroughHolds(plan, step);
      step.status = "done";
      step.finishedAt = Date.now();
      this.deps.store.log(plan.source, "plan.step.done", { id: plan.id, step: step.index, reattached: true, ended: seen ? "watched" : "unseen" });
      const unseen = `The file from step ${n} ended while the server was restarting, so the server didn't see how. Check the part.`;
      const next = plan.steps[step.index + 1];
      if (!next) {
        this.finish(plan, "done", seen ? undefined : unseen);
        this.notice(seen ? "success" : "warning", `Plan finished: ${plan.title}`, seen ? undefined : unseen, seen ? undefined : planTopic(plan.id));
        return;
      }
      plan.current = next.index;
      const message = seen
        ? `Step ${n} played its file to the end after the server restarted. Continue to run step ${next.index + 1} (${next.description}).`
        : `${unseen} Then Continue to run step ${next.index + 1} (${next.description}).`;
      await this.pauseFor(plan, { kind: "restarted", step: next.index, partial: false, message });
      this.skipRestarted = false;
      await this.loop(plan, next.index);
    } catch (e) {
      if (plan.status === "aborted") return;
      const msg = e instanceof Interrupt ? (e.fail ?? (e.pause && "message" in e.pause ? `Step ${n}: ${e.pause.message}` : "interrupted")) : e instanceof Error ? e.message : String(e);
      this.finish(plan, "failed", msg);
      this.notice("error", `Plan failed: ${plan.title}`, msg, planTopic(plan.id));
    }
  }

  /** The first status the machine sends from now on (it may still be connecting after a restart). */
  private async statusAfterRestart(plan: Plan): Promise<MachineStatus> {
    // Count statuses rather than compare times: one received in the same millisecond is older.
    const seen = this.statusCount;
    for (;;) {
      this.checkStop(plan);
      const st = this.deps.driver.lastStatus;
      if (this.deps.driver.connection === "connected" && st && this.statusCount > seen) return st;
      await this.nextStatus();
    }
  }

  /** Wait for Will's Continue (or Skip), then carry on in the normal loop. */
  private async resumeRestored(plan: Plan): Promise<void> {
    try {
      await this.waitWake(plan);
    } catch {
      return; // cancelled or stopped
    }
    let from = plan.current ?? 0;
    const step = plan.steps[from];
    if (step && this.skipRestarted) {
      step.status = "skipped";
      step.finishedAt = Date.now();
      from++;
    } else if (step && step.status !== "done") {
      // Run it again from the start (re-checked against the live machine first).
      step.startedAt = undefined;
      step.finishedAt = undefined;
      step.error = undefined;
      step.output = [];
      step.status = "pending";
    }
    this.skipRestarted = false;
    await this.loop(plan, from);
  }

  private statusWaiters: (() => void)[] = [];
  private nextStatus(): Promise<void> {
    return new Promise((r) => {
      const t = setTimeout(done, 500);
      const self = this;
      function done() {
        clearTimeout(t);
        r();
      }
      self.statusWaiters.push(done);
    });
  }

  private holdGraceUntil = 0;

  /** Statuses received since start (see statusAfterRestart). */
  private statusCount = 0;

  private onStatus(s: MachineStatus): void {
    this.statusCount++;
    for (const w of this.statusWaiters.splice(0)) w();
    if (s.state === "Alarm") this.lastAlarmAt = Date.now();
    // Paused by a feed hold, and the machine was resumed some other way (the job strip, Studio,
    // the button on the machine): the plan carries on too, instead of showing a stale pause.
    const plan = this.running ? this.plans.get(this.running) : undefined;
    // Only Run counts: STOP (hold + soft reset) leaves the machine Idle or in Alarm, never Run.
    if (plan?.status === "paused" && plan.pause?.kind === "hold" && s.state === "Run" && !this.stopRequested) {
      const pause = plan.pause;
      this.deps.store.log("server", "plan.continued", { id: plan.id, pause, reason: "machine resumed" });
      plan.status = "running";
      plan.pause = undefined;
      this.update(plan);
      this.wake?.();
    }
  }

  private onConnection(_c: ConnectionState): void {
    for (const w of this.statusWaiters.splice(0)) w();
  }

  private finish(plan: Plan, status: Plan["status"], message: string | undefined): void {
    plan.status = status;
    plan.message = message;
    plan.pause = undefined;
    const cur = plan.current !== undefined ? plan.steps[plan.current] : undefined;
    if (cur && (cur.status === "running" || cur.status === "awaiting_confirm")) {
      cur.status = status === "done" ? "done" : "failed";
      cur.error = message;
      cur.finishedAt = Date.now();
    }
    for (const s of plan.steps) if (s.status === "pending" && status !== "done") s.status = "skipped";
    if (this.running === plan.id) this.running = undefined;
    this.confirmed.delete(plan.id);
    this.deps.store.log(plan.source, `plan.${status}`, { id: plan.id, message, results: plan.results });
    this.update(plan);
  }

  private update(plan: Plan): void {
    plan.updatedAt = Date.now();
    this.persist(plan);
    this.emit("plan", plan);
    this.resolveTopics(plan);
  }

  /**
   * A plan running again (resumed, or the pause answered) ends its own pause toast, and one stopped
   * by Will ends all of its toasts. A new plan, proposed or running, moves past earlier plans that
   * failed or ended unseen.
   */
  private resolveTopics(plan: Plan): void {
    const own = planTopic(plan.id);
    if (plan.status === "running" || plan.status === "aborted" || plan.status === "rejected" || plan.status === "declined") this.topics.resolve(own);
    if (plan.status === "proposed" || plan.status === "running") {
      this.topics.resolveWhere((t) => {
        if (t === own || !t.startsWith("plan:")) return false;
        const other = this.plans.get(t.slice("plan:".length))?.status;
        return other !== "running" && other !== "paused";
      });
    }
  }

  private notice(level: NoticeLevel, title: string, body: string | undefined, topic?: string): void {
    if (topic) this.topics.opened(topic);
    this.emit("notify", level, title, body, topic);
  }

  private persist(plan: Plan): void {
    this.save.run({ id: plan.id, createdAt: plan.createdAt, updatedAt: plan.updatedAt, source: plan.source, status: plan.status, conversationId: plan.conversationId ?? null, json: JSON.stringify(plan) });
  }

  private load(id: string): Plan | undefined {
    const r = this.deps.store.db.prepare("SELECT json FROM plans WHERE id = ?").get(id) as { json: string } | undefined;
    return r ? (JSON.parse(r.json) as Plan) : undefined;
  }

  private must(id: string): Plan {
    const p = this.plans.get(id) ?? this.load(id);
    if (!p) throw new Error(`No plan ${id}`);
    if (!this.plans.has(id)) this.plans.set(id, p);
    return p;
  }

  isActive(p: Plan): boolean {
    return ACTIVE.has(p.status);
  }
}
