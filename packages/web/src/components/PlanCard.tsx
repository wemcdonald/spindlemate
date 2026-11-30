import { useState } from "react";
import type { CapturedValue, Plan, PlanStep, Verdict } from "@mc/protocol";

export interface PlanActions {
  approve: (id: string) => void;
  decline: (id: string) => void;
  continue: (id: string) => void;
  stop: () => void;
  /** End the plan at a confirm prompt without touching the machine. */
  cancel: (id: string) => void;
}

const VERDICT_LABEL: Record<Verdict, string> = { auto: "auto", confirm: "asks you", blocked: "blocked" };
const STEP_ICON: Record<PlanStep["status"], string> = {
  pending: "○",
  awaiting_confirm: "?",
  running: "▶",
  done: "✓",
  failed: "✗",
  skipped: "–",
};

export function fmtValue(v: CapturedValue["value"]): string {
  if (typeof v === "number") return v.toFixed(3);
  return Object.entries(v)
    .map(([k, n]) => `${k.toUpperCase()}${n.toFixed(3)}`)
    .join(" ");
}

function StepRow({ step, current }: { step: PlanStep; current: boolean }) {
  const [open, setOpen] = useState(current || step.verdict.verdict !== "auto");
  return (
    <li className={`plan-step st-${step.status} ${current ? "cur" : ""}`}>
      <div className="ps-head" onClick={() => setOpen(!open)}>
        <span className="ps-icon">{STEP_ICON[step.status]}</span>
        <span className="ps-desc">
          {step.index + 1}. {step.description}
        </span>
        <span className={`chip v-${step.verdict.verdict}`} title={step.verdict.reasons.join("\n")}>
          {VERDICT_LABEL[step.verdict.verdict]}
        </span>
      </div>
      {open && (
        <div className="ps-body">
          <pre className="gcode">{step.gcode.join("\n")}</pre>
          {step.verdict.reasons.length > 0 && (
            <ul className="small dim reasons">
              {step.verdict.reasons.map((r, i) => (
                <li key={i}>{r}</li>
              ))}
            </ul>
          )}
          {step.expect && <div className="small">Expect: {step.expect}</div>}
          {step.captured && (
            <div className="small">
              Captured <strong>{step.captured.name}</strong>: {fmtValue(step.captured.value)}
            </div>
          )}
          {step.error && <div className="small bad">{step.error}</div>}
          {step.output.length > 0 && <pre className="gcode out">{step.output.slice(-8).join("\n")}</pre>}
        </div>
      )}
    </li>
  );
}

/**
 * One plan: English + G-code + the classifier's verdict per step, and the approval controls.
 * The confirm question is the big, obvious thing when the plan is waiting on Will.
 */
export function PlanCard({ plan, actions, busy }: { plan: Plan; actions: PlanActions; busy: boolean }) {
  const [asked, setAsked] = useState(false);
  const pause = plan.pause;
  const live = plan.status === "running" || plan.status === "paused";
  return (
    <div className={`plancard pc-${plan.status}`}>
      <div className="pc-head">
        <strong>{plan.title}</strong>
        <span className="chip">{plan.source}</span>
        <span className={`chip ps-${plan.status}`}>{plan.status}</span>
      </div>
      {plan.summary && <div className="small">{plan.summary}</div>}
      {pause?.kind === "confirm" && (
        <div className="confirmq" role="alert">
          <div>{pause.prompt}</div>
          <div className="btnrow">
            <button className="active" onClick={() => actions.continue(plan.id)}>
              Yes, continue
            </button>
            <button className="danger" onClick={() => actions.cancel(plan.id)}>
              No, cancel plan
            </button>
          </div>
        </div>
      )}
      {pause && pause.kind !== "confirm" && (
        <div className="confirmq warnq" role="alert">
          <div>
            Paused ({pause.kind.replace("_", " ")}): {pause.message}
          </div>
          <div className="btnrow">
            <button onClick={() => actions.continue(plan.id)}>Continue</button>
            <button className="danger" onClick={actions.stop}>
              Stop plan
            </button>
          </div>
        </div>
      )}
      <ol className="plan-steps">
        {plan.steps.map((s) => (
          <StepRow key={s.index} step={s} current={plan.current === s.index && live} />
        ))}
      </ol>
      {Object.keys(plan.results).length > 0 && (
        <div className="small results">
          {Object.values(plan.results).map((r) => (
            <div key={r.name}>
              <strong>{r.name}</strong>: {fmtValue(r.value)}
            </div>
          ))}
        </div>
      )}
      {plan.message && <div className={`small ${plan.status === "done" ? "" : "bad"}`} style={{ whiteSpace: "pre-wrap" }}>{plan.message}</div>}
      {plan.status === "proposed" && (
        <div className="btnrow">
          {asked ? (
            <span className="confirm">
              <span className="dim small">Run this plan ({plan.mode.replaceAll("_", " ")})?</span>
              <button className="active" disabled={busy} onClick={() => { setAsked(false); actions.approve(plan.id); }}>
                Run
              </button>
              <button onClick={() => setAsked(false)}>Cancel</button>
            </span>
          ) : (
            <>
              <button className="active" disabled={busy} title={busy ? "Another plan or job is active" : undefined} onClick={() => setAsked(true)}>
                Approve
              </button>
              <button onClick={() => actions.decline(plan.id)}>Decline</button>
            </>
          )}
        </div>
      )}
      {live && pause === undefined && (
        <div className="btnrow">
          <button className="stop" onClick={actions.stop}>
            STOP
          </button>
        </div>
      )}
    </div>
  );
}
