import { useLayoutEffect, useRef, useState } from "react";
import { RECOVERY_TEXT, alarmInfo, type HumanRequest } from "@mc/protocol";
import { isPlanActive, planActions } from "../../plans.ts";
import { useStore, type UiState } from "../../store.ts";
import { openPartView, revealPane, selectStep } from "../../ui.ts";
import { hms } from "../../util.ts";
import { toolName, waitingFor } from "../../tools.ts";
import { send } from "../../ws.ts";

interface Action {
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
}

function jobProgress(s: UiState): AttentionItem["progress"] {
  const p = s.status?.progress;
  if (!p) return undefined;
  const pct = Math.min(100, Math.max(0, p.percent));
  const rem = p.percent > 0 ? (p.elapsedSec * (100 - p.percent)) / p.percent : undefined;
  return { pct, meta: `${pct.toFixed(0)}% · L${p.lines.toLocaleString()}${rem !== undefined ? ` · ~${hms(rem)} left` : ""}` };
}

function humanItem(r: HumanRequest, i: number): AttentionItem {
  const at = { runId: r.runId, piece: r.piece, opId: r.opId };
  const openRun = { label: "Open Part", kind: "plain" as const, run: openPartView };
  const base = { key: `hr-${i}-${r.kind}-${r.opId}`, fromRun: true, progress: undefined };
  switch (r.kind) {
    case "start_op":
      return {
        ...base,
        level: "warn",
        title: `Piece ${r.piece}: start ${r.title}`,
        detail: r.blockedBy.length ? `Blocked: ${r.blockedBy.join("; ")}` : undefined,
        actions: [{ label: "Start", kind: "primary", run: () => send({ type: "opStart", ...at }), disabled: r.blockedBy.length ? r.blockedBy.join("; ") : undefined }, openRun],
      };
    case "checklist":
      return { ...base, level: "warn", title: `Piece ${r.piece}: checklist`, detail: r.items.join(" · "), actions: [{ label: "Done", kind: "primary", run: () => send({ type: "opChecklistDone", ...at }) }, openRun] };
    case "measure":
      return { ...base, level: "warn", title: `Piece ${r.piece}: enter measurements`, detail: r.features.map((f) => f.name).join(", "), actions: [{ label: "Measure…", kind: "primary", run: openPartView }] };
    case "approve_adjust":
      return {
        ...base,
        level: "warn",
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
    case "gate_failed":
      return { ...base, level: "bad", title: `Piece ${r.piece}: gate failed`, detail: r.failures.join("; "), actions: [{ label: "Retry", kind: "primary", run: () => send({ type: "opRetry", ...at }) }, openRun] };
  }
}

/** Every open request, most urgent first. */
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
        title: pause.prompt,
        detail: `${p.title} · step ${pause.step + 1} of ${p.steps.length}`,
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
  for (const p of plans.filter((x) => x.status === "proposed")) {
    out.push({
      key: `proposed-${p.id}`,
      level: "info",
      fromRun: false,
      title: `Plan waiting for approval: ${p.title}`,
      detail: `${p.steps.length} steps · from ${p.source}`,
      progress: undefined,
      actions: [{ label: "Review", kind: "primary", run: () => { revealPane("copilot"); selectStep({ planId: p.id, step: 0 }); } }],
    });
  }
  return out;
}

function ActionButton({ a }: { a: Action }) {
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

/** Publish the strip's height as --attn-h, so toasts stack below it instead of over its buttons. */
function useAttnHeight(shown: boolean) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    const root = document.documentElement;
    const set = () => root.style.setProperty("--attn-h", `${el ? el.offsetHeight : 0}px`);
    set();
    if (!el || typeof ResizeObserver === "undefined") return () => root.style.setProperty("--attn-h", "0px");
    const ro = new ResizeObserver(set);
    ro.observe(el);
    return () => {
      ro.disconnect();
      root.style.setProperty("--attn-h", "0px");
    };
  }, [shown]);
  return ref;
}

function Strip({ items, phone }: { items: AttentionItem[]; phone: boolean }) {
  const ref = useAttnHeight(items.length > 0);
  const [open, setOpen] = useState(false);
  const top = items[0];
  if (!top) return null;
  const more = items.length - 1;
  return (
    <div ref={ref} className={`attn lvl-${top.level} ${phone ? "card" : ""}`} role={top.level === "bad" ? "alert" : "status"} aria-live="polite">
      <span className="ic" aria-hidden="true">{top.level === "info" ? "i" : "!"}</span>
      <div className="attn-text">
        <b>{top.title}</b> {top.detail && <span className="dim">{top.detail}</span>}
      </div>
      <div className="sp" />
      {top.progress && (
        <>
          <div className="bar attn-bar"><i style={{ width: `${top.progress.pct}%` }} /></div>
          <span className="meta">{top.progress.meta}</span>
        </>
      )}
      <div className="attn-acts">
        {top.actions.map((a) => <ActionButton key={a.label} a={a} />)}
      </div>
      {more > 0 && (
        <button className="chip more" aria-expanded={open} title={open ? "Hide the other waiting items" : items.slice(1).map((i) => i.title).join("\n")} onClick={() => setOpen(!open)}>
          {open ? "Hide" : `${more} more waiting`} {open ? "▴" : "▾"}
        </button>
      )}
      {open && more > 0 && (
        <div className="attn-more" role="list" aria-label="Also waiting">
          {items.slice(1).map((i) => (
            <div key={i.key} role="listitem" className={`attn-row lvl-${i.level}`}>
              <span className="ic" aria-hidden="true">{i.level === "info" ? "i" : "!"}</span>
              <div className="attn-text">
                <b>{i.title}</b> {i.detail && <span className="dim">{i.detail}</span>}
              </div>
              <div className="attn-acts">
                {i.actions.map((a) => <ActionButton key={a.label} a={a} />)}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * Under the top bar: the single most urgent open request (non-modal). A Part run's progress lives
 * in the job strip above the bed; its requests (start, checklist, measure…) still show here.
 */
export function AttentionArea({ phone }: { phone: boolean }) {
  const s = useStore();
  return <Strip items={attentionItems(s)} phone={phone} />;
}
