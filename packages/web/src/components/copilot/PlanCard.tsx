import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { confirmText, workOriginName, type CapturedValue, type Plan, type PlanStep, type Verdict, type WcsName } from "@spindlemate/protocol";
import { useLive } from "../../live.ts";
import { useStore } from "../../store.ts";
import { sameStep, setHover, useUi } from "../../ui.ts";
import { activeTool } from "../../tools.ts";
import { handStops, stopsText } from "./handStops.ts";
import { fmt3 } from "../../util.ts";
import { probeNeed } from "./probeNeed.ts";
import "./PlanCard.css";

export interface PlanActions {
  approve: (id: string) => void;
  decline: (id: string) => void;
  continue: (id: string) => void;
  /** After a restart cut a step short: go on from the next step instead of running it again. */
  skip: (id: string) => void;
  stop: () => void;
  /** End the plan at a confirm prompt (or after a restart) without touching the machine. */
  cancel: (id: string) => void;
}

const VERDICT_LABEL: Record<Verdict, string> = { auto: "auto", confirm: "asks", blocked: "blocked" };
const VERDICT_CLS: Record<Verdict, string> = { auto: "", confirm: "ask", blocked: "bad" };
const STEP_ICON: Record<PlanStep["status"], string> = { pending: "", awaiting_confirm: "?", running: "▶", done: "✓", failed: "✗", skipped: "–" };

export function fmtValue(v: CapturedValue["value"]): string {
  if (typeof v === "number") return v.toFixed(3);
  return Object.entries(v)
    .map(([k, n]) => `${k.toUpperCase()}${n.toFixed(3)}`)
    .join(" ");
}

// --- requirements (P8): live ✓/✗ checks shown first; Approve stays disabled with the reason ---

interface Req {
  label: string;
  /** undefined = can't tell (server doesn't report it) */
  ok: boolean | undefined;
  why: string | undefined;
}

function useRequirements(plan: Plan): Req[] {
  const status = useStore((s) => s.status);
  const probe = useStore((s) => s.probeState);
  const toolState = useStore((s) => s.toolState);
  const requireCheck = useStore((s) => s.settings?.safety?.requireProbeCheck) !== false;
  const live = useLive();
  const cats = new Set(plan.steps.flatMap((s) => s.verdict.categories));
  const reqs: Req[] = [];
  const state = status?.state;
  reqs.push({ label: "idle", ok: state === undefined ? undefined : state === "Idle", why: state && state !== "Idle" ? `machine is ${state}` : undefined });
  reqs.push({ label: "live link", ok: live.level === "live", why: live.level === "live" ? undefined : live.seen });
  if (cats.has("unhomed_motion")) reqs.push({ label: "homed", ok: false, why: "machine not homed" });
  if (cats.has("probe")) {
    const tool = toolState?.tool ?? status?.tool?.number;
    if (probe) {
      const need = probeNeed(plan.steps, tool, probe, requireCheck);
      if (need) reqs.push({ label: need.failedCheckAllowed ? "probe check failed, allowed" : need.ok && need.loadedBy !== undefined ? `probe goes in at step ${need.loadedBy + 1}` : "probe registered", ok: need.ok, why: need.failedCheckAllowed ? "The probe failed its signal check. Settings → Safety lets it probe anyway." : need.why });
    } else {
      reqs.push({ label: "probe registered", ok: undefined, why: `server doesn't report probe state; active tool T${tool ?? "?"}` });
    }
  }
  const blocked = plan.steps.filter((s) => s.verdict.verdict === "blocked");
  reqs.push({ label: "checks", ok: blocked.length === 0, why: blocked.length ? `${blocked.length} blocked step${blocked.length > 1 ? "s" : ""}` : undefined });
  return reqs;
}

// --- offset diffs (P7): steps that write offsets show before → after (predicted) ---

interface DiffLine {
  target: string;
  before: number | undefined;
  after: number | undefined;
  predicted: boolean;
  /** "contact Z − TLO": the new value depends on where a probe touches */
  contact: string | undefined;
}

const WCS_P = ["G54", "G54", "G55", "G56", "G57", "G58", "G59"]; // P0 = active; P1..P6

function useOffsetDiffs(plan: Plan): Map<number, DiffLine[]> {
  const status = useStore((s) => s.status);
  const wcsOffsets = useStore((s) => s.wcsOffsets);
  const activeWcs = useStore((s) => s.activeWcs) ?? "G54";
  const tloLive = useStore((s) => s.toolState?.tlo ?? s.status?.tool?.tlo ?? 0);
  return useMemo(() => {
    const out = new Map<number, DiffLine[]>();
    if (!status) return out;
    let pos = { x: status.mpos.x, y: status.mpos.y, z: status.mpos.z };
    // after a probe the position is the contact point, which nobody knows until it runs
    const atContact = { x: false, y: false, z: false };
    for (const step of plan.steps) {
      if (step.verdict.categories.includes("offset_write")) {
        const lines: DiffLine[] = [];
        for (const g of step.gcode) {
          const m = /G10\s*L(2|20)\s*P(\d)/i.exec(g);
          if (!m) continue;
          const p = Number(m[2]);
          const wcs = p === 0 ? activeWcs : (WCS_P[p] ?? `P${p}`);
          for (const ax of ["x", "y", "z"] as const) {
            const w = new RegExp(`${ax}\\s*(-?\\d*\\.?\\d+)`, "i").exec(g.replace(/G10\s*L\d+\s*P\d/i, ""));
            if (!w) continue;
            const v = Number(w[1]);
            const known = wcsOffsets[wcs as keyof typeof wcsOffsets]?.[ax];
            const before = known ?? (wcs === activeWcs ? status.mpos[ax] - status.wpos[ax] - (ax === "z" ? tloLive : 0) : undefined);
            const captured = step.captured?.value;
            const actual = captured && typeof captured === "object" && ax in captured ? (captured as Record<string, number>)[ax] : undefined;
            const contact = m[1] === "20" && atContact[ax] && actual === undefined;
            const after = actual ?? (m[1] === "2" ? v : pos[ax] - v - (ax === "z" ? tloLive : 0));
            lines.push({ target: `${workOriginName(wcs as WcsName)} (${wcs}) ${ax.toUpperCase()} offset, machine:`, before, after, predicted: actual === undefined, contact: contact ? `contact ${ax.toUpperCase()}${v ? ` − ${v}` : ""}${ax === "z" ? " − TLO" : ""}` : undefined });
          }
        }
        if (lines.length) out.set(step.index, lines);
      }
      const end = step.verdict.predictedEnd;
      if (step.verdict.categories.includes("probe")) {
        for (const g of step.gcode) for (const ax of ["x", "y", "z"] as const) if (/G38/i.test(g) && new RegExp(ax, "i").test(g.replace(/G38\.\d/i, ""))) atContact[ax] = true;
      } else if (end && !step.verdict.categories.includes("offset_write")) {
        atContact.x = atContact.y = atContact.z = false;
      }
      if (end) pos = end;
    }
    return out;
  }, [plan, status?.mpos.x, status?.mpos.y, status?.mpos.z, wcsOffsets, activeWcs, tloLive]); // eslint-disable-line
}

function Diff({ lines }: { lines: DiffLine[] }) {
  return (
    <div className="diff">
      {lines.map((d) => (
        <div key={d.target}>
          <div className="m">− {d.target} {d.before !== undefined ? fmt3(d.before) : "?"}</div>
          <div className="p">
            + {d.target}{" "}
            {d.contact !== undefined ? (
              <>
                = {d.contact} <span className="faint">(from the probe)</span>
              </>
            ) : (
              <>
                {d.predicted ? "≈ " : ""}
                {d.after !== undefined ? fmt3(d.after) : "?"}
                {d.predicted ? " (predicted)" : ""}
              </>
            )}
          </div>
        </div>
      ))}
    </div>
  );
}

/**
 * A step's G-code and the machine's replies, folded under "G-code" unless Settings → Features →
 * "Show G-code expanded" is on. The step's words and the checker's reasons come first.
 */
function StepGcode({ step, showGcode }: { step: PlanStep; showGcode: boolean }) {
  if (step.gcode.length === 0 && step.output.length === 0) return null;
  return (
    <details className="step-gc" open={showGcode}>
      <summary className="small dim">
        G-code{step.gcode.length > 0 ? ` (${step.gcode.length} line${step.gcode.length === 1 ? "" : "s"})` : ""}
        {step.output.length > 0 ? " and machine replies" : ""}
      </summary>
      {step.gcode.length > 0 && <pre className="gcode">{step.gcode.join("\n")}</pre>}
      {step.output.length > 0 && <pre className="gcode out">{step.output.slice(-8).join("\n")}</pre>}
    </details>
  );
}

function StepRow({ plan, step, current, hands, diff }: { plan: Plan; step: PlanStep; current: boolean; hands: string | undefined; diff: DiffLine[] | undefined }) {
  const [open, setOpen] = useState(current);
  const showGcode = useStore((s) => s.settings?.features.showGcode === true);
  const hovered = useUi((s) => sameStep(s.hover, plan.id, step.index));
  const selected = useUi((s) => sameStep(s.selected, plan.id, step.index));
  const ref = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (current) setOpen(true);
  }, [current]);
  useEffect(() => {
    if (selected) {
      ref.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
      setOpen(true);
    }
  }, [selected]);
  const v = step.verdict.verdict;
  // Folded row: the step's words, then why it asks (or its G-code when Will wants G-code shown).
  const why = v !== "auto" && !(step.trusted && v === "confirm") ? step.verdict.reasons[0] : hands !== undefined ? `The machine stops here for you to ${hands}` : undefined;
  return (
    <li
      ref={ref}
      className={`step st-${step.status} ${current ? "cur" : ""} ${hovered ? "hl" : ""} ${selected ? "sel" : ""}`}
      onMouseEnter={() => setHover({ planId: plan.id, step: step.index })}
      onMouseLeave={() => setHover(undefined)}
    >
      <button className="step-h" onClick={() => setOpen(!open)} aria-expanded={open}>
        <span className="i">{STEP_ICON[step.status] || step.index + 1}</span>
        <span className="d">
          {step.description}
          {!open && (showGcode && step.gcode.length > 0 ? <code>{step.gcode.join(" · ")}</code> : why !== undefined && <span className="why">{why}</span>)}
        </span>
        {hands !== undefined && v === "auto" && step.waitFor === undefined ? (
          <span className="v ask" title={`The machine stops for you to ${hands}`}>
            needs you
          </span>
        ) : step.trusted && v === "confirm" && step.waitFor === undefined ? (
          <span className="v ok" title={["Clean repeat: this step asked last time and ran cleanly, so it doesn't ask now.", ...step.verdict.reasons].join("\n")}>
            safe on repeat
          </span>
        ) : (
          <span className={`v ${VERDICT_CLS[step.waitFor !== undefined && v === "auto" ? "confirm" : v]}`} title={[...(step.waitFor !== undefined ? [`Waits for you: ${step.waitFor}`] : []), ...step.verdict.reasons].join("\n")}>
            {step.waitFor !== undefined && v !== "blocked" ? "waits for you" : VERDICT_LABEL[v]}
          </span>
        )}
      </button>
      {diff && <Diff lines={diff} />}
      {open && (
        <div className="step-b">
          {step.waitFor !== undefined && <div className="small">Waits for you: {step.waitFor}</div>}
          {step.verdict.reasons.length > 0 && (
            <ul className="reasons">
              {step.verdict.reasons.map((r, i) => (
                <li key={i}>{r}</li>
              ))}
            </ul>
          )}
          {step.expect && <div className="small">Expect: {step.expect}</div>}
          {step.captured && (
            <div className="small">
              Captured <b>{step.captured.name}</b>: <span className="mono">{fmtValue(step.captured.value)}</span>
            </div>
          )}
          {step.error && <div className="small bad">{step.error}</div>}
          <StepGcode step={step} showGcode={showGcode} />
        </div>
      )}
    </li>
  );
}

/** Consecutive auto steps folded into one row in long plans ("3 auto steps"). */
function Folded({ plan, steps, onOpen }: { plan: Plan; steps: PlanStep[]; onOpen: () => void }) {
  const hovered = useUi((s) => s.hover?.planId === plan.id && steps.some((x) => x.index === s.hover?.step));
  const first = steps[0];
  const last = steps[steps.length - 1];
  if (!first || !last) return null;
  return (
    <li className={`step folded ${hovered ? "hl" : ""}`}>
      <button className="step-h" onClick={onOpen} aria-label={`Show ${steps.length} auto steps`}>
        <span className="i">⋯</span>
        <span className="d">
          {steps.length} auto steps <span className="faint">({first.index + 1}–{last.index + 1}: {steps.map((s) => s.description).join(", ").slice(0, 80)})</span>
        </span>
        <span className="v">auto</span>
      </button>
    </li>
  );
}

const LONG = 6;

/** Review (or a tapped notification) asked for this plan: bring its Run button into view and mark the card a moment. */
function useShown(planId: string, card: RefObject<HTMLDivElement | null>): boolean {
  const asked = useUi((s) => s.shownPlan === planId);
  const [flash, setFlash] = useState(false);
  useEffect(() => {
    if (!asked) return;
    // after the chat's own scroll to its end, when the pane has only just opened
    const t = setTimeout(() => {
      useUi.setState({ shownPlan: undefined }); // pressing Review again shows it again
      const el = card.current;
      if (!el) return;
      const foot = el.querySelector<HTMLElement>(".plan-f, .confirmq") ?? el;
      const room = el.closest(".log")?.clientHeight ?? window.innerHeight;
      (el.offsetHeight > room ? foot : el).scrollIntoView({ block: el.offsetHeight > room ? "end" : "center" });
      setFlash(true);
    }, 60);
    return () => clearTimeout(t);
  }, [asked, card]);
  useEffect(() => {
    if (!flash) return;
    const t = setTimeout(() => setFlash(false), 1800);
    return () => clearTimeout(t);
  }, [flash]);
  return flash;
}

/**
 * One plan: requirements, steps (English, then the checker's reasons, then folded G-code), offset diffs, and the approval
 * controls. The confirm question is the obvious thing when the plan waits on Will.
 */
export function PlanCard({ plan, actions, busy }: { plan: Plan; actions: PlanActions; busy: boolean }) {
  const s0 = plan.steps[0];
  // A first step that waits for Will pauses after Run anyway, so the card doesn't ask it beside Run.
  const firstAsks = s0 && s0.waitFor === undefined && (s0.verdict.verdict === "confirm" || plan.mode === "per_step") ? confirmText(s0.checkerPrompt, s0.confirmPrompt, `${s0.description}.`) : undefined;
  const [expanded, setExpanded] = useState(false);
  const pause = plan.pause;
  const live = plan.status === "running" || plan.status === "paused";
  const reqs = useRequirements(plan);
  const diffs = useOffsetDiffs(plan);
  const tool = useStore((s) => activeTool(s.status, s.toolState?.tool));
  const stops = handStops(plan.steps, plan.status === "proposed" ? tool : undefined);
  const card = useRef<HTMLDivElement>(null);
  const flash = useShown(plan.id, card);
  const picked = useUi((s) => (s.selected?.planId === plan.id ? s.selected.step : undefined));
  const failing = reqs.filter((r) => r.ok === false);
  const counts = { auto: 0, confirm: 0, blocked: 0 };
  for (const s of plan.steps) counts[s.trusted && s.verdict.verdict === "confirm" ? "auto" : s.verdict.verdict]++;
  const blockedReason = plan.status === "proposed" && failing.length ? `Blocked now: ${failing.map((r) => r.why ?? r.label).join("; ")}` : undefined;
  const approveOff = busy ? "Another plan or job is active" : blockedReason;

  // fold long plans: keep asks/blocked/current/diff steps and the ones that need hands, fold runs of ≥2 plain auto steps
  const fold = plan.steps.length > LONG && !expanded;
  const rows: ({ kind: "step"; step: PlanStep } | { kind: "fold"; steps: PlanStep[] })[] = [];
  let run: PlanStep[] = [];
  const flush = () => {
    if (run.length >= 2) rows.push({ kind: "fold", steps: run });
    else run.forEach((s) => rows.push({ kind: "step", step: s }));
    run = [];
  };
  for (const s of plan.steps) {
    const plain = s.verdict.verdict === "auto" && s.waitFor === undefined && !diffs.has(s.index) && !stops.has(s.index) && picked !== s.index && !(live && plan.current === s.index) && s.status !== "failed";
    if (fold && plain) run.push(s);
    else {
      flush();
      rows.push({ kind: "step", step: s });
    }
  }
  flush();

  return (
    <div ref={card} className={`plan pc-${plan.status}${flash ? " shown" : ""}`}>
      <div className="plan-h">
        <b>{plan.title}</b>
        {counts.confirm > 0 && <span className="v ask">{counts.confirm} ask</span>}
        {counts.blocked > 0 && <span className="v bad">{counts.blocked} blocked</span>}
        <span className={`v ${plan.status === "done" ? "ok" : plan.status === "running" ? "run" : plan.status === "paused" ? "ask" : plan.status === "failed" || plan.status === "rejected" ? "bad" : ""}`}>{plan.status}</span>
        <span className="v" title="Proposed by">{plan.source}</span>
      </div>
      {plan.summary && <div className="plan-sum">{plan.summary}</div>}
      {plan.repeat &&
        (plan.repeat.verified ? (
          <div className="plan-repeat ok" title="The server checked it: same steps and lines, small changes only, same tool, tool length and work origin, the earlier plan ran cleanly and nothing alarmed since.">
            Repeat · {plan.repeat.cleanRuns} clean run{plan.repeat.cleanRuns === 1 ? "" : "s"}
            {plan.repeat.changes.length > 0 ? ` · changed: ${plan.repeat.changes.join(", ")}` : " · no changes"}
            {plan.repeat.autoStarted ? " · started without asking, as you said" : ""}
          </div>
        ) : (
          <div className="plan-repeat" title="The copilot called this a repeat; the server didn't accept it, so every step asks as usual.">
            Not a repeat: {plan.repeat.reason}
          </div>
        ))}
      {(plan.status === "proposed" || live) && (
        <div className="reqs" aria-label="Requirements">
          <span className="lbl">Requires</span>
          {reqs.map((r) => (
            <span key={r.label} className={`req ${r.ok === true ? "ok" : r.ok === false ? "no" : "unk"}`} title={r.why}>
              {r.ok === true ? "✓" : r.ok === false ? "✗" : "?"} {r.label}
            </span>
          ))}
        </div>
      )}
      {pause && (
        // The answer lives in the Now bar (one place to act); the card says what it's waiting on.
        <div className={`confirmq ${pause.kind === "confirm" ? "" : "warnq"}`} role="status">
          <div className="prewrap">{pause.kind === "confirm" ? pause.prompt : pause.kind === "restarted" ? pause.message : `Paused (${pause.kind.replace("_", " ")}): ${pause.message}`}</div>
          <div className="nowptr">
            <b>Waiting for you</b> · answer in the Now bar at the top
          </div>
        </div>
      )}
      <ol className="steps">
        {rows.map((r) =>
          r.kind === "step" ? (
            <StepRow key={r.step.index} plan={plan} step={r.step} current={plan.current === r.step.index && live} hands={stops.get(r.step.index)} diff={diffs.get(r.step.index)} />
          ) : (
            <Folded key={`f${r.steps[0]?.index ?? 0}`} plan={plan} steps={r.steps} onOpen={() => setExpanded(true)} />
          ),
        )}
      </ol>
      {plan.steps.length > LONG && expanded && (
        <button className="link small fold-toggle" title="Fold the auto steps back into one row" onClick={() => setExpanded(false)}>
          Collapse auto steps
        </button>
      )}
      {Object.keys(plan.results).length > 0 && (
        <div className="results">
          {Object.values(plan.results).map((r) => (
            <div key={r.name}>
              <span className="lbl">{r.name}</span> <span className="mono">{fmtValue(r.value)}</span>
            </div>
          ))}
        </div>
      )}
      {plan.message && <div className={`plan-msg ${plan.status === "done" ? "" : "bad"}`}>{plan.message}</div>}
      {plan.status === "proposed" && firstAsks && (
        <div className="plan-first" role="note">
          <span className="lbl">Run also answers step 1</span> <span className="prewrap">{firstAsks}</span>
        </div>
      )}
      {plan.status === "proposed" && stops.size > 0 && (
        <div className="plan-first" role="note">
          <span className="lbl">After Run</span> {stopsText(stops)}
        </div>
      )}
      {plan.status === "proposed" && (
        <div className="plan-f">
          <button className="primary" disabled={approveOff !== undefined} title={approveOff ?? "Run the plan"} onClick={() => actions.approve(plan.id)}>
            Run
          </button>
          <button title="Reject this plan; nothing runs" onClick={() => actions.decline(plan.id)}>Decline</button>
          <span className="sp" />
          {approveOff ? <span className="small bad blocked-why">{approveOff}</span> : <span className="lbl" title="The plan passed the server's safety checks">checked ✓</span>}
        </div>
      )}
      {live && pause === undefined && (
        <div className="plan-f">
          <button className="danger solid" title="Stop the plan and halt the machine" onClick={actions.stop}>Stop plan</button>
          <span className="sp" />
          <span className="lbl">step {(plan.current ?? 0) + 1} / {plan.steps.length}</span>
        </div>
      )}
    </div>
  );
}
