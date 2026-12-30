import { useState } from "react";
import { RECOVERY_TEXT, alarmInfo, jobTimeLeft, type HumanRequest } from "@spindlemate/protocol";
import { isPlanActive, planActions } from "../../plans.ts";
import { useProjectStore } from "../../projectStore.ts";
import { useStore, type UiState } from "../../store.ts";
import { openPartView, revealPane, selectStep, showPlan } from "../../ui.ts";
import { handStops, stopsText } from "../copilot/handStops.ts";
import { probeNeed } from "../copilot/probeNeed.ts";
import { hms } from "../../util.ts";
import { activeTool, toolName, waitingFor } from "../../tools.ts";
import { send } from "../../ws.ts";
import { axesWords, probeZeroZ, zeroOrigin } from "../../origin.ts";
import { accessoryCommand, workOriginName, type OriginNeed } from "@spindlemate/protocol";

export interface Action {
  label: string;
  kind: "primary" | "danger" | "plain";
  run: () => void;
  /** two-step: ask "<label>?" inline before running */
  confirm?: boolean;
  disabled?: string | undefined;
}

export interface AttentionItem {
  key: string;
  level: "bad" | "warn" | "info";
  /** comes from a Part run's human request */
  fromRun: boolean;
  title: string;
  detail: string | undefined;
  progress: { pct: number; meta: string } | undefined;
  actions: Action[];
  /** A line under the title that says the request may be out of date, and why. */
  stale?: string | undefined;
  /** The text must be read before answering (a confirm's checker words, a checklist): the phone's one-line bar opens it first. */
  read?: boolean | undefined;
  /** The detail as separate items (a checklist): shown as a list wherever there's room for the full text. */
  list?: string[] | undefined;
  /** A status line under the title, e.g. which work origin this step sets and which axes are done. */
  note?: string | undefined;
}

function jobProgress(s: UiState): AttentionItem["progress"] {
  const p = s.status?.progress;
  if (!p) return undefined;
  const pct = Math.min(100, Math.max(0, p.percent));
  const rem = jobTimeLeft(s.job.estimate, p);
  return { pct, meta: `${pct.toFixed(0)}% · L${p.lines.toLocaleString()}${rem !== undefined ? ` · ~${hms(rem)} left` : ""}` };
}

/** Open the Part a run belongs to (switching Parts when another one, or none, is open), then show it. */
function openRunPart(runId: string): void {
  const ps = useProjectStore.getState();
  const partId = ps.runs[runId]?.partId;
  if (partId !== undefined && partId !== ps.openPartId) send({ type: "partOpen", partId });
  openPartView();
}

function humanItem(r: HumanRequest, i: number): AttentionItem {
  const item = humanItemBody(r, i);
  // Every run request can end its run: an old run left open would otherwise sit in the bar for good.
  const name = useProjectStore.getState().runs[r.runId]?.name;
  item.actions.push({ label: "End run", kind: "plain", confirm: true, run: () => send({ type: "runAbort", runId: r.runId }) });
  // Name the run: with several open, or the Part not open, the request alone doesn't say whose it is.
  if (name !== undefined) item.detail = item.detail === undefined ? name : `${name} · ${item.detail}`;
  return item;
}

/** "Sets work origin 1 (G54): X ✓ · Y ✓ · Z not set" */
function originNote(o: OriginNeed): string {
  const marks = o.axes.map((a) => `${a.toUpperCase()} ${o.set.includes(a) ? "✓" : "not set"}`).join(" · ");
  return `Sets ${workOriginName(o.wcs)} (${o.wcs}): ${marks}`;
}

/**
 * A checklist step that sets its setup's work origin: buttons that write that origin (selecting it
 * first), for the axes not set yet; Done asks first while any are missing.
 */
/** Why another probe can't start now: a plan is open (its own question is in the Now bar above this one). */
function planOpen(): string | undefined {
  const p = Object.values(useStore.getState().plans).find(isPlanActive);
  return p ? `"${p.title}" is ${p.status === "paused" ? "waiting for you" : "running"}` : undefined;
}

function originActions(o: OriginNeed, done: () => void): Action[] {
  const missing = o.axes.filter((a) => !o.set.includes(a));
  const active = useStore.getState().activeWcs;
  const xy = missing.filter((a) => a !== "z");
  const out: Action[] = [];
  if (xy.length) out.push({ label: `Set ${o.wcs} ${axesWords(xy)} here`, kind: "primary", confirm: true, run: () => zeroOrigin(o.wcs, xy, active) });
  if (missing.includes("z")) out.push({ label: `Probe Z (sets ${o.wcs} Z0)`, kind: xy.length ? "plain" : "primary", run: () => probeZeroZ(o.wcs), disabled: planOpen() });
  out.push(missing.length ? { label: `Done without ${o.wcs} ${missing.map((a) => a.toUpperCase()).join(" ")}`, kind: "plain", confirm: true, run: done } : { label: "Done", kind: "primary", run: done });
  return out;
}

/** Suction is only in the diagnose report, so ask for one after: the step's warning goes when it says on. */
function turnSuctionOn(): void {
  send({ type: "command", line: accessoryCommand("suction", true) });
  send({ type: "diagnose" });
}

function humanItemBody(r: HumanRequest, i: number): AttentionItem {
  const at = { runId: r.runId, piece: r.piece, opId: r.opId };
  const openRun = { label: "Open Part", kind: "plain" as const, run: () => openRunPart(r.runId) };
  const base = { key: `hr-${i}-${r.kind}-${r.opId}`, fromRun: true, progress: undefined };
  switch (r.kind) {
    case "start_op":
      return {
        ...base,
        level: "warn",
        read: r.warnings.length > 0,
        title: `Piece ${r.piece}: start ${r.title}`,
        detail: r.blockedBy.length ? `Blocked: ${r.blockedBy.join("; ")}` : r.warnings.length ? `Check first: ${r.warnings.join("; ")}` : undefined,
        note: r.note,
        actions: [
          ...(r.suctionOff ? [{ label: "Turn suction on", kind: "primary" as const, run: turnSuctionOn }] : []),
          {
            label: r.warnings.length ? "Start anyway" : "Start",
            kind: r.suctionOff ? "plain" : "primary",
            run: () => send({ type: "opStart", ...at, acknowledge: r.warnings.length ? true : undefined }),
            disabled: r.blockedBy.length ? r.blockedBy.join("; ") : undefined,
          },
          openRun,
        ],
      };
    case "checklist": {
      const done = () => send({ type: "opChecklistDone", ...at });
      if (!r.origin) return { ...base, read: true, level: "warn", title: `Piece ${r.piece}: checklist`, detail: r.items.join(" · "), list: r.items, actions: [{ label: "Done", kind: "primary", run: done }, openRun] };
      return { ...base, read: true, level: "warn", title: `Piece ${r.piece}: checklist`, detail: r.items.join(" · "), list: r.items, note: originNote(r.origin), actions: [...originActions(r.origin, done), openRun] };
    }
    case "measure":
      return { ...base, level: "warn", title: `Piece ${r.piece}: enter measurements`, detail: r.features.map((f) => f.name).join(", "), actions: [{ label: "Measure…", kind: "primary", run: openPartView }] };
    case "approve_adjust":
      return {
        ...base,
        level: "warn",
        read: true,
        title: `Piece ${r.piece}: approve offset adjustment`,
        detail: r.diff.map((d) => `${d.target} ${d.before?.toFixed(3) ?? "?"} → ${d.after?.toFixed(3) ?? "?"}`).join(" · "),
        actions: [{ label: "Apply", kind: "primary", run: () => send({ type: "opApproveAdjust", ...at }) }, openRun],
      };
    case "align":
      return {
        ...base,
        level: "warn",
        title: `Align round ${r.round}: ${r.instruction}`,
        detail: `error ${r.magnitude.toFixed(3)}${r.angleDeg !== undefined ? ` at ${r.angleDeg.toFixed(0)}°` : ""}`,
        actions: [
          { label: "Re-measure", kind: "primary", run: () => send({ type: "opAlignContinue", ...at }) },
          { label: "Done", kind: "plain", run: () => send({ type: "opAlignDone", ...at }) },
        ],
      };
    case "check":
      return {
        ...base,
        level: "warn",
        title: r.question,
        detail: `Piece ${r.piece}`,
        actions: [
          { label: "Yes", kind: "primary", run: () => send({ type: "opCheckAnswer", ...at, ok: true }) },
          { label: "No", kind: "plain", run: () => send({ type: "opCheckAnswer", ...at, ok: false }) },
        ],
      };
    case "mark_op":
      return {
        ...base,
        level: "warn",
        read: true,
        title: r.status === "passed" ? `Mark ${r.title} done on piece ${r.piece}?` : `Skip ${r.title} on piece ${r.piece}?`,
        detail: `The copilot says: ${r.reason}`,
        actions: [
          { label: r.status === "passed" ? "Mark done" : "Skip it", kind: "primary", run: () => send({ type: "opMarkAnswer", ...at, ok: true }) },
          { label: "No", kind: "plain", run: () => send({ type: "opMarkAnswer", ...at, ok: false }) },
        ],
      };
    case "gate_failed":
      return { ...base, level: "bad", title: `Piece ${r.piece}: gate failed`, detail: r.failures.join("; "), actions: [{ label: "Retry", kind: "primary", run: () => send({ type: "opRetry", ...at }) }, { label: "Done another way", kind: "plain", run: () => send({ type: "opMark", ...at, status: "passed", note: "Done another way (marked from the Now bar)" }) }, openRun] };
  }
}

const STALE_MS = 30 * 60_000;
const firstPara = (t: string) => t.split(/\n\s*\n/)[0]?.trim() ?? t;
const restParas = (t: string) => t.split(/\n\s*\n/).slice(1).join("\n").trim() || undefined;
const hhmm = (ts: number) => new Date(ts).toTimeString().slice(0, 5);

/**
 * Everything open, most urgent first: alarms, a paused plan, a tool change, what is moving the
 * machine now (plan or job), a paused job, a Part run's requests, then plans waiting for approval.
 */
export function attentionItems(s: UiState): AttentionItem[] {
  const out: AttentionItem[] = [];
  const st = s.status;
  if (st && (st.state === "Alarm" || st.haltReason !== undefined)) {
    const info = st.haltReason !== undefined ? alarmInfo(st.haltReason) : undefined;
    out.push({
      key: "alarm",
      level: "bad",
      fromRun: false,
      title: st.state === "Alarm" ? `ALARM${info ? ` #${info.code}: ${info.meaning}` : ""}` : `Halted${info ? ` #${info.code}: ${info.meaning}` : ""}`,
      detail: info ? RECOVERY_TEXT[info.recovery] : "Alarm without a reason code. Try Unlock or Reset.",
      progress: undefined,
      actions: [
        ...(info?.recovery === "unlock" || !info ? [{ label: "Unlock", kind: "primary" as const, run: () => send({ type: "unlock" }), disabled: s.readOnly ? "Read-only" : undefined }] : []),
        { label: "Reset", kind: "plain", run: () => send({ type: "realtime", action: "reset" }), disabled: s.readOnly ? "Read-only" : undefined },
      ],
    });
  }
  const plans = Object.values(s.plans).sort((a, b) => b.updatedAt - a.updatedAt);
  for (const p of plans.filter(isPlanActive)) {
    const pause = p.pause;
    if (!pause) continue;
    if (pause.kind === "confirm") {
      out.push({
        key: `plan-${p.id}-${pause.step}`,
        level: "warn",
        fromRun: false,
        // the checker's words come first (what the machine will do), the plan's own question after
        read: true,
        title: firstPara(pause.prompt),
        detail: [restParas(pause.prompt), `${p.title} · step ${pause.step + 1} of ${p.steps.length}`].filter(Boolean).join("\n"),
        progress: undefined,
        actions: [
          { label: "Continue", kind: "primary", run: () => planActions.continue(p.id) },
          { label: "Cancel plan", kind: "plain", run: () => planActions.cancel(p.id) },
          { label: "Show", kind: "plain", run: () => selectStep({ planId: p.id, step: pause.step }) },
        ],
      });
    } else if (pause.kind === "restarted") {
      out.push({
        key: `plan-${p.id}-restarted-${pause.step}`,
        level: "warn",
        fromRun: false,
        title: pause.message,
        detail: `${p.title} · step ${pause.step + 1} of ${p.steps.length}`,
        progress: undefined,
        actions: [
          { label: pause.partial ? `Run step ${pause.step + 1} again` : "Continue", kind: "primary", run: () => planActions.continue(p.id) },
          ...(pause.partial ? [{ label: `Skip step ${pause.step + 1}`, kind: "plain" as const, run: () => planActions.skip(p.id) }] : []),
          { label: "Cancel plan", kind: "plain", run: () => planActions.cancel(p.id) },
          { label: "Show", kind: "plain", run: () => selectStep({ planId: p.id, step: pause.step }) },
        ],
      });
    } else {
      out.push({
        key: `plan-${p.id}-${pause.kind}`,
        level: pause.kind === "alarm" || pause.kind === "probe_failed" ? "bad" : "warn",
        fromRun: false,
        title: `Plan paused (${pause.kind.replace("_", " ")}): ${pause.message}`,
        detail: `${p.title} · step ${pause.step + 1}`,
        progress: undefined,
        actions: [
          { label: "Continue", kind: "primary", run: () => planActions.continue(p.id) },
          { label: "Stop plan", kind: "danger", run: planActions.stop },
        ],
      });
    }
  }
  const job = s.job;
  const jobName = job.path?.split("/").pop();
  const jobActive = job.phase === "running" || job.phase === "starting" || job.phase === "uploading";
  // What is moving the machine now ranks above older requests (a Part run's "start Op 30").
  const runningPlan = plans.find((p) => p.status === "running" && !p.pause);
  if (runningPlan && st?.state !== "Tool") {
    const cur = runningPlan.current ?? 0;
    const step = runningPlan.steps[cur];
    out.push({
      key: `plan-running-${runningPlan.id}`,
      level: "info",
      fromRun: false,
      title: step ? step.description : runningPlan.title,
      detail: `${runningPlan.title} · step ${cur + 1} of ${runningPlan.steps.length}`,
      progress: jobActive ? jobProgress(s) : undefined,
      actions: [
        { label: "Stop plan", kind: "danger", run: planActions.stop },
        { label: "Show", kind: "plain", run: () => { revealPane("copilot"); selectStep({ planId: runningPlan.id, step: cur }); } },
      ],
    });
  } else if (jobActive && st?.state !== "Tool") {
    out.push({
      key: "jobrunning",
      level: "info",
      fromRun: false,
      title: `${jobName ?? "Job"} is running`,
      detail: undefined,
      progress: jobProgress(s),
      actions: [{ label: "Pause", kind: "plain", run: () => send({ type: "jobPause" }), disabled: s.readOnly ? "Read-only" : undefined }],
    });
  }
  if (st?.state === "Tool" || job.phase === "toolchange") {
    const t = waitingFor(st);
    const inJob = job.phase === "toolchange";
    const plan = plans.find((p) => p.status === "running" || p.status === "paused");
    const where = inJob ? `${jobName ?? "Job"} paused at a manual tool change.` : plan ? `Plan "${plan.title}" is changing tools.` : "Manual tool change (M6).";
    out.push({
      key: "toolchange",
      level: "warn",
      fromRun: false,
      title: `Put ${t !== undefined ? toolName(t) : "the tool"} in the spindle, then press Continue.`,
      detail: `${where} Continue measures it on the tool setter; the button on the front of the machine does the same.`,
      progress: inJob ? jobProgress(s) : undefined,
      actions: [
        { label: "Continue", kind: "primary", run: () => send({ type: "toolContinue" }) },
        ...(inJob ? [{ label: "Abort", kind: "plain" as const, confirm: true, run: () => send({ type: "jobAbort" }) }] : []),
      ],
    });
  } else if (job.phase === "paused") {
    out.push({
      key: "jobpaused",
      level: "info",
      fromRun: false,
      title: `${jobName ?? "Job"} is paused.`,
      detail: job.message,
      progress: jobProgress(s),
      actions: [
        { label: "Resume", kind: "primary", run: () => send({ type: "jobResume" }) },
        { label: "Abort", kind: "plain", confirm: true, run: () => send({ type: "jobAbort" }) },
      ],
    });
  } else if (job.phase === "failed") {
    out.push({ key: "jobfailed", level: "bad", fromRun: false, title: `${jobName ?? "Job"} failed`, detail: job.message, progress: undefined, actions: [{ label: "Dismiss", kind: "plain", run: () => useStore.setState({ job: { ...job, phase: "idle" } }) }] });
  }
  s.humanRequests.forEach((r, i) => out.push(humanItem(r, i)));
  for (const a of s.codeAsks) {
    const part = useProjectStore.getState().parts.find((x) => x.id === a.partId)?.name ?? a.partId;
    out.push({
      key: `code-${a.id}`,
      level: "warn",
      fromRun: false,
      read: true,
      title: "Run this in the Part?",
      detail: [
        a.command,
        a.reason ? `${a.reason}${a.changed.length ? `: ${a.changed.slice(0, 6).join(", ")}${a.changed.length > 6 ? ` and ${a.changed.length - 6} more` : ""}` : ""}.` : undefined,
        `It runs in ${part}'s sandbox: it can only write inside the Part's folder, and nothing here moves the machine. (Settings → Copilot → Safety)`,
      ]
        .filter(Boolean)
        .join("\n"),
      progress: undefined,
      actions: [
        { label: "Run it", kind: "primary", run: () => send({ type: "codeAnswer", id: a.id, run: true }) },
        { label: "Don't run", kind: "plain", run: () => send({ type: "codeAnswer", id: a.id, run: false }) },
        { label: "Chat", kind: "plain", run: () => revealPane("copilot") },
      ],
    });
  }
  const busyNow = plans.some(isPlanActive) || jobActive || job.phase === "paused" || job.phase === "toolchange";
  for (const p of plans.filter((x) => x.status === "proposed")) {
    const age = Date.now() - p.createdAt;
    const tool = activeTool(st, s.toolState?.tool);
    const stops = handStops(p.steps, tool);
    // Nothing in it asks and its probe is in: one press runs it. Anything to read first is on the card.
    const probeOk = s.probeState === undefined || probeNeed(p.steps, tool, s.probeState, s.settings?.safety?.requireProbeCheck !== false)?.ok !== false;
    const simple = p.mode !== "per_step" && p.steps.every((x) => x.waitFor === undefined && (x.verdict.verdict === "auto" || x.trusted === true)) && probeOk && !busyNow;
    out.push({
      key: `proposed-${p.id}`,
      level: "info",
      fromRun: false,
      title: `Plan waiting for approval: ${p.title}`,
      detail: `${p.steps.length} steps · from ${p.source} · ${hhmm(p.createdAt)}`,
      note: stops.size > 0 ? `After Run, ${stopsText(stops)}` : undefined,
      progress: undefined,
      stale: age > STALE_MS ? `Proposed ${Math.round(age / 60000)} min ago; the machine may have moved on since.` : undefined,
      actions: [
        ...(simple ? [{ label: "Run", kind: "primary" as const, run: () => planActions.approve(p.id), disabled: s.readOnly ? "Read-only" : undefined }] : []),
        { label: "Review", kind: simple ? "plain" : "primary", run: () => showPlan(p.id) },
        { label: "Discard", kind: "plain", run: () => planActions.decline(p.id) },
      ],
    });
  }
  return out;
}

export function ActionButton({ a }: { a: Action }) {
  const [asking, setAsking] = useState(false);
  const cls = a.kind === "primary" ? "primary" : a.kind === "danger" ? "danger" : "";
  if (asking) {
    return (
      <span className="confirm">
        <span className="small dim">{a.label}?</span>
        <button className="danger" onClick={() => { setAsking(false); a.run(); }}>Yes</button>
        <button onClick={() => setAsking(false)}>No</button>
      </span>
    );
  }
  return (
    <button className={cls} disabled={a.disabled !== undefined} title={a.disabled} onClick={() => (a.confirm ? setAsking(true) : a.run())}>
      {a.label}
      {a.confirm ? "…" : ""}
    </button>
  );
}
