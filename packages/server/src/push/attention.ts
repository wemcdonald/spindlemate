import { createHash } from "node:crypto";
import {
  alarmInfo,
  jobTimeLeft,
  RECOVERY_TEXT,
  type ClientMessage,
  type CodeRunAsk,
  type ConnectionState,
  type HumanRequest,
  type JobState,
  type MachineStatus,
  type Plan,
  type PushActionId,
  type PushCategory,
  type PushKind,
  type ServerMessage,
} from "@spindlemate/protocol";
import { toolWords } from "../toolChange.js";

/**
 * What is waiting for Will right now, built from the same messages the browsers get. The web app's
 * Now bar draws the same list with its own buttons (Attention.tsx); this one feeds the phone.
 * No I/O, so the whole policy of "what is worth a notification" is testable.
 */
export interface OpenItem {
  /** Names this one request. It changes when the request does, so an old notification can't answer a new one. */
  key: string;
  kind: PushKind;
  title: string;
  body: string;
  category: PushCategory;
  /** What each of the category's buttons sends. */
  actions: Partial<Record<PushActionId, ClientMessage>>;
  /** The plan to open, for a plan's notification. */
  planId?: string | undefined;
}

/** The running job, for the Live Activity. */
export interface JobView {
  key: string;
  name: string;
  phase: "running" | "paused" | "toolchange" | "done" | "failed" | "aborted" | "ended";
  percent: number;
  /** when it should end (ms), while it runs */
  endsAt: number | undefined;
  detail: string | undefined;
}

/** What survives a server restart, so a request that still waits keeps its key. */
export interface AttentionMemory {
  toolSince?: number | undefined;
  alarmSince?: number | undefined;
  lostSince?: number | undefined;
}

/** The machine has to be gone this long, with a job on it, before that's worth an alert. */
export const LOST_MS = 60_000;
/** With no job on it, a machine gone this long is off or in other hands: its alarm or tool change stops waiting. */
export const GONE_MS = 2 * 60_000;
/** A notification shows about this much. Longer text can't be answered from it, only opened. */
export const READABLE = 600;

const ACTIVE_JOB = new Set<JobState["phase"]>(["starting", "running", "paused", "toolchange"]);
const hash = (v: unknown): string => createHash("sha1").update(JSON.stringify(v)).digest("hex").slice(0, 10);

/**
 * A failed step whose cause already has its own notification: the alarm that stopped it, or the
 * plan or job that failed. The Now bar still asks what to do with the step.
 */
const saidAlready = (r: HumanRequest): boolean => r.kind === "gate_failed" && r.failures.length > 0 && r.failures.every((f) => /\balarm\b/i.test(f) || /\bPlan ".*" (?:failed|aborted)/.test(f) || /\bjob (?:failed|aborted|stopped)/i.test(f));

export class Attention {
  private status: MachineStatus | undefined;
  private connection: ConnectionState = "disconnected";
  private job: JobState | undefined;
  private plans = new Map<string, Plan>();
  private requests: HumanRequest[] = [];
  private asks: CodeRunAsk[] = [];
  private toolSince: number | undefined;
  private alarmSince: number | undefined;
  private lostSince: number | undefined;
  /** when the machine stopped answering (undefined while it answers) */
  private goneSince: number | undefined;

  constructor(
    memory: AttentionMemory = {},
    private readonly now: () => number = Date.now,
  ) {
    this.toolSince = memory.toolSince;
    this.alarmSince = memory.alarmSince;
    this.lostSince = memory.lostSince;
    this.goneSince = this.now();
  }

  get memory(): AttentionMemory {
    return { toolSince: this.toolSince, alarmSince: this.alarmSince, lostSince: this.lostSince };
  }

  /** Take in a message the browsers got. Returns true when it can change what is waiting. */
  feed(m: ServerMessage): boolean {
    switch (m.type) {
      case "status":
        this.status = m.status;
        this.toolSince = m.status.state === "Tool" ? (this.toolSince ?? this.now()) : undefined;
        this.alarmSince = this.alarmed ? (this.alarmSince ?? this.now()) : undefined;
        return true;
      case "connection":
        this.connection = m.connection;
        this.goneSince = this.connected ? undefined : (this.goneSince ?? this.now());
        // "released" is Will handing the machine to another app
        if (this.connected || m.connection === "released") this.lostSince = undefined;
        else if (this.jobActive) this.lostSince ??= this.now();
        return true;
      case "job":
        this.job = m.job;
        return true;
      case "plan":
        this.plans.set(m.plan.id, m.plan);
        return true;
      case "plans":
        for (const p of m.plans) this.plans.set(p.id, p);
        return true;
      case "humanRequests":
        this.requests = m.requests;
        return true;
      case "codeAsks":
        this.asks = m.asks;
        return true;
      default:
        return false;
    }
  }

  private get alarmed(): boolean {
    return this.status !== undefined && (this.status.state === "Alarm" || this.status.haltReason !== undefined);
  }

  get jobActive(): boolean {
    return this.job !== undefined && ACTIVE_JOB.has(this.job.phase);
  }

  get connected(): boolean {
    return this.connection === "connected";
  }

  /** Which file is running, for a notification's text. */
  get jobName(): string | undefined {
    return this.job?.path?.split("/").pop();
  }

  /** Everything waiting, most urgent first. */
  items(): OpenItem[] {
    const out: OpenItem[] = [];
    const gone = !this.jobActive && this.goneSince !== undefined && this.now() - this.goneSince >= GONE_MS;
    // alarmSince alone, not the status: after a server restart the status isn't known yet
    if (this.alarmSince !== undefined && !gone) {
      const info = this.status?.haltReason !== undefined ? alarmInfo(this.status.haltReason) : undefined;
      out.push({
        key: `alarm-${this.alarmSince}`,
        kind: "alarm",
        title: info ? `Alarm ${info.code}: ${info.meaning}` : "Alarm",
        body: [this.jobName && this.job?.phase === "failed" ? `${this.jobName} stopped.` : undefined, info ? RECOVERY_TEXT[info.recovery] : "No reason given. Open the app to unlock or reset."].filter(Boolean).join(" "),
        category: "INFO",
        actions: {},
      });
    }
    if (this.lostSince !== undefined && this.now() - this.lostSince >= LOST_MS) {
      out.push({
        key: `lost-${this.lostSince}`,
        kind: "alarm",
        title: "Lost the machine during a job",
        body: `No answer from the machine for a minute. ${this.jobName ?? "The job"} may still be running: check on it.`,
        category: "INFO",
        actions: {},
      });
    }
    const plans = [...this.plans.values()].sort((a, b) => b.updatedAt - a.updatedAt);
    // the alarm (or the lost link) already says why a plan stopped
    const said = (p: Plan) => (p.pause?.kind === "alarm" && this.alarmSince !== undefined && !gone) || (p.pause?.kind === "link_lost" && this.lostSince !== undefined);
    for (const p of plans) if (p.status === "paused" && p.pause && !said(p)) out.push(planItem(p));
    if (this.toolSince !== undefined && !gone) {
      const t = this.status?.tool?.extra[0];
      const next = toolWords(t !== undefined && t >= 0 ? t : undefined);
      const left = this.secondsLeft();
      const where = this.job?.phase === "toolchange" ? `${this.jobName ?? "The job"} is waiting${left !== undefined && left >= 60 ? `, about ${Math.round(left / 60)} min left after this` : ""}.` : "The machine is waiting.";
      out.push({
        key: `tool-${this.toolSince}`,
        kind: "needs",
        title: `Tool change: ${next}`,
        body: `Put ${next} in the spindle. ${where} Continue measures it on the tool setter.`,
        category: "TOOL",
        actions: { continue: { type: "toolContinue" } },
      });
    }
    for (const r of this.requests) if (!saidAlready(r)) out.push(requestItem(r));
    for (const a of this.asks) {
      const body = [a.command, a.reason ? `Asks because it ${a.reason}.` : undefined].filter(Boolean).join("\n");
      out.push({
        key: `code-${a.id}`,
        kind: "needs",
        title: "The copilot wants to run a command",
        body,
        ...(body.length <= READABLE
          ? { category: "RUNCODE" as const, actions: { run: { type: "codeAnswer", id: a.id, run: true }, no: { type: "codeAnswer", id: a.id, run: false } } as OpenItem["actions"] }
          : { category: "INFO" as const, actions: {} }),
      });
    }
    for (const p of plans)
      if (p.status === "proposed") {
        out.push({
          key: `plan-${p.id}-proposed`,
          kind: "plans",
          title: "Plan to approve",
          body: `${p.title} (${p.steps.length} step${p.steps.length === 1 ? "" : "s"})`,
          category: "PLAN",
          actions: { discard: { type: "planDecline", id: p.id } },
          planId: p.id,
        });
      }
    return out;
  }

  private secondsLeft(): number | undefined {
    return jobTimeLeft(this.job?.estimate, this.status?.progress);
  }

  /** The job, while there is one (or how the last one ended). */
  jobView(): JobView | undefined {
    const j = this.job;
    if (!j || j.startedAt === undefined || (j.phase === "idle" && j.endedAt === undefined) || j.phase === "uploading" || j.phase === "starting") return undefined;
    // idle with an end: it finished while the server was down
    const phase = j.phase === "idle" ? "ended" : j.phase;
    const left = this.secondsLeft();
    const t = this.status?.tool?.extra[0];
    return {
      key: `job-${j.startedAt}`,
      name: this.jobName ?? "Job",
      phase,
      percent: phase === "done" ? 100 : Math.min(100, Math.max(0, Math.round(this.status?.progress?.percent ?? 0))),
      endsAt: phase === "running" && left !== undefined ? this.now() + left * 1000 : undefined,
      detail: phase === "toolchange" ? `Put ${toolWords(t !== undefined && t >= 0 ? t : undefined)} in the spindle` : phase === "failed" || phase === "ended" ? j.message : undefined,
    };
  }

  /** The Live Activity's own buttons. */
  jobActions(): Partial<Record<PushActionId, ClientMessage>> {
    switch (this.job?.phase) {
      case "running":
        return { pause: { type: "jobPause" } };
      case "paused":
        return { resume: { type: "jobResume" } };
      case "toolchange":
        return { continue: { type: "toolContinue" } };
      default:
        return {};
    }
  }
}

function planItem(p: Plan): OpenItem {
  const pause = p.pause!;
  const step = `Step ${pause.step + 1} of ${p.steps.length}`;
  if (pause.kind === "confirm") {
    const short = pause.prompt.length <= READABLE;
    return {
      key: `plan-${p.id}-${pause.step}-${hash(pause.prompt)}`,
      kind: "needs",
      title: p.title,
      // The checker's words must be read before Continue, so Continue is only offered when they all fit.
      body: short ? `${pause.prompt}\n${step}` : `${pause.prompt.slice(0, READABLE)}… Open the app to read it all.`,
      category: short ? "CONFIRM" : "INFO",
      actions: short ? { continue: { type: "planContinue", id: p.id }, cancel: { type: "planCancel", id: p.id } } : {},
      planId: p.id,
    };
  }
  return {
    key: `plan-${p.id}-${pause.step}-${pause.kind}`,
    kind: pause.kind === "alarm" || pause.kind === "probe_failed" || pause.kind === "link_lost" ? "alarm" : "needs",
    title: `Plan paused: ${p.title}`,
    body: `${pause.message}\n${step}`,
    category: "INFO",
    actions: {},
    planId: p.id,
  };
}

function requestItem(r: HumanRequest): OpenItem {
  const at = { runId: r.runId, piece: r.piece, opId: r.opId };
  const base = { key: `run-${hash([r.kind, at, "round" in r ? r.round : undefined, "items" in r ? r.items : undefined, "status" in r ? r.status : undefined])}`, kind: "needs" as const, category: "INFO" as PushCategory, actions: {} };
  const piece = `Piece ${r.piece}`;
  switch (r.kind) {
    case "start_op": {
      const clear = r.blockedBy.length === 0 && r.warnings.length === 0;
      return {
        ...base,
        title: `${piece}: ready to start ${r.title}`,
        body: [r.blockedBy.length ? `Blocked: ${r.blockedBy.join("; ")}` : r.warnings.length ? `Check first: ${r.warnings.join("; ")}` : r.note === undefined ? "Nothing to check first." : undefined, r.note].filter(Boolean).join(" "),
        ...(clear ? { category: "START" as const, actions: { start: { type: "opStart", ...at } as ClientMessage } } : {}),
      };
    }
    case "checklist":
      return { ...base, title: `${piece}: checklist`, body: r.items.map((i) => `• ${i}`).join("\n") };
    case "measure":
      return { ...base, title: `${piece}: enter measurements`, body: r.features.map((f) => f.name).join(", ") };
    case "approve_adjust":
      return { ...base, title: `${piece}: approve an offset adjustment`, body: r.diff.map((d) => `${d.target}: ${d.before?.toFixed(3) ?? "?"} to ${d.after?.toFixed(3) ?? "?"}`).join("\n") };
    case "align":
      return { ...base, title: `${piece}: align, round ${r.round}`, body: r.instruction };
    case "check":
      return { ...base, title: `${piece}: question`, body: r.question, category: "YESNO", actions: { yes: { type: "opCheckAnswer", ...at, ok: true }, no: { type: "opCheckAnswer", ...at, ok: false } } };
    case "mark_op":
      return {
        ...base,
        title: r.status === "passed" ? `Mark ${r.title} done?` : `Skip ${r.title}?`,
        body: `${piece}. The copilot says: ${r.reason}`,
        category: "MARK",
        actions: { mark: { type: "opMarkAnswer", ...at, ok: true }, no: { type: "opMarkAnswer", ...at, ok: false } },
      };
    case "gate_failed":
      return { ...base, kind: "alarm", title: `${piece}: check failed`, body: r.failures.join("; ") };
  }
}
