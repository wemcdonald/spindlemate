import { SignedInput } from "../SignedInput.tsx";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { create } from "zustand";
import { workOriginName, type RoutineRequest } from "@spindlemate/protocol";
import { isPlanActive, usePlanList } from "../../plans.ts";
import { useMotionBlock } from "../../live.ts";
import { RO_TIP } from "../../util.ts";
import { useStore } from "../../store.ts";
import { send } from "../../ws.ts";
import { fmtValue } from "../copilot/PlanCard.tsx";
import { ActionButton, attentionItems } from "../shell/Attention.tsx";

const num = (s: string): number | undefined => (s.trim() !== "" && Number.isFinite(Number(s)) ? Number(s) : undefined);

function F(props: { label: string; value: string; onChange: (v: string) => void; hint?: string | undefined; required?: boolean }) {
  const bad = props.value.trim() !== "" ? num(props.value) === undefined : props.required === true;
  return (
    <label className="field">
      <span className="dim small">{props.label}</span>
      <SignedInput value={props.value} className={bad ? "invalid" : undefined} aria-invalid={bad} onValue={props.onChange} />
      {props.hint && <span className="dim small">{props.hint}</span>}
    </label>
  );
}

/** Optional number: blank = leave out. Invalid text is reported by `F` and blocks submit. */
function opt(s: string): { ok: boolean; v: number | undefined } {
  if (s.trim() === "") return { ok: true, v: undefined };
  const v = num(s);
  return { ok: v !== undefined, v };
}

/**
 * The form pressed last, so its plan's question, or why the server refused it, shows under that
 * button. `sent`: pressed, and nothing has come back yet. `after`: the newest toast at the press.
 */
const useAsked = create<{ form: string | undefined; sent: boolean; after: number }>(() => ({ form: undefined, sent: false, after: 0 }));
const newestToast = (): number => Math.max(0, ...useStore.getState().toasts.map((t) => t.id));
/** With no plan after this long, the press came to nothing (refused: the server says why): let go of the button. */
const SENT_MS = 6000;

/** The question (or progress) of the plan that is open now, with its buttons, where the person is looking. */
function OpenPlan() {
  const s = useStore();
  const it = attentionItems(s).find((i) => i.key.startsWith("plan-"));
  if (!it) return null;
  return (
    <div className={`probe-ask lvl-${it.level}`} role="group" aria-label="Waiting for you" aria-live="polite">
      <b>{it.title}</b>
      {it.note && <span className="small">{it.note}</span>}
      {it.detail && <span className="small prewrap">{it.detail}</span>}
      <div className="btnrow">
        {it.actions.map((a) => (
          <ActionButton key={a.label} a={a} />
        ))}
      </div>
    </div>
  );
}

function Form(props: { title: string; blurb: string; action: string; valid: boolean; onSubmit: () => void; children: ReactNode }) {
  const block = useMotionBlock();
  const state = useStore((s) => s.status?.state);
  const asked = useAsked();
  const open = useStore((s) => Object.values(s.plans).find(isPlanActive));
  const mine = asked.form === props.title;
  const refused = useStore((s) => (mine ? s.toasts.find((t) => t.id > asked.after && t.title.startsWith("Not started")) : undefined));
  const paused = open?.status === "paused" ? `"${open.title}" is waiting for you: answer it first` : undefined;
  const why = (asked.sent ? "Starting…" : undefined) ?? block ?? paused ?? (state !== "Idle" ? `Only while the machine is idle (it is ${state ? state.toLowerCase() : "not reporting"})` : undefined);
  return (
    <fieldset className="settings-section">
      <legend>{props.title}</legend>
      <div className="dim small">{props.blurb} Starts when you press {props.action}; the Now bar shows each step, with Stop.</div>
      <div className="grid2">{props.children}</div>
      <div className="btnrow">
        <button className="primary" disabled={!props.valid || why !== undefined} title={why ?? `${props.action} with these values. Nothing else to approve; Stop is in the Now bar.`} onClick={() => {
          useAsked.setState({ form: props.title, sent: true, after: newestToast() });
          props.onSubmit();
        }}>
          {mine && asked.sent ? "Starting…" : props.action}
        </button>
        {why !== undefined && !asked.sent && !(mine && open) && <span className="dim small">{why}</span>}
      </div>
      {mine && open && <OpenPlan />}
      {refused && !open && (
        <div className="probe-ask lvl-bad" role="group" aria-label="Not started">
          <b>{refused.title}</b>
          {refused.body && <span className="small prewrap">{refused.body}</span>}
        </div>
      )}
    </fieldset>
  );
}

/** Pressing the button is the approval: the server runs the plan at once (the safety check still applies). */
function submit(routine: RoutineRequest): void {
  send({ type: "routineSubmit", routine, start: true });
}

/** Shared "where to probe" + descent fields for Z probe and stock length. */
function useZFields() {
  const [useCurrent, setUseCurrent] = useState(true);
  const [x, setX] = useState("");
  const [y, setY] = useState("");
  const [rapidDown, setRapidDown] = useState("");
  const [maxDepth, setMaxDepth] = useState("30");
  const [feed, setFeed] = useState("100");
  const xy = useCurrent ? { ok: true, x: undefined, y: undefined } : { ok: num(x) !== undefined && num(y) !== undefined, x: num(x), y: num(y) };
  const rd = opt(rapidDown);
  const fd = opt(feed);
  const md = num(maxDepth);
  const valid = xy.ok && rd.ok && fd.ok && md !== undefined && md > 0;
  const fields = (
    <>
      <label className="check">
        <input type="checkbox" title="Probe straight down from where the probe is now (no retract first), instead of going to an X/Y you enter" checked={useCurrent} onChange={(e) => setUseCurrent(e.target.checked)} />
        From where the probe is now
      </label>
      {!useCurrent && (
        <>
          <F label="X (machine mm)" value={x} onChange={setX} required />
          <F label="Y (machine mm)" value={y} onChange={setY} required />
        </>
      )}
      <F label="Rapid down (mm)" value={rapidDown} onChange={setRapidDown} hint={useCurrent ? "Optional fast descent from here before probing" : "Optional fast descent from clearance before probing"} />
      <F label="Max probe depth (mm)" value={maxDepth} onChange={setMaxDepth} required hint={useCurrent ? "How far down from here to look for the surface" : "How far down from clearance (machine Z -1) to look for the surface"} />
      <F label="Feed (mm/min)" value={feed} onChange={setFeed} />
    </>
  );
  const opts = () => ({
    ...(xy.x !== undefined && xy.y !== undefined ? { x: xy.x, y: xy.y } : { fromHere: true }),
    ...(rd.v !== undefined ? { rapidDown: rd.v } : {}),
    maxDepth: md ?? 0,
    ...(fd.v !== undefined ? { feed: fd.v } : {}),
  });
  return { valid, fields, opts };
}

function ProbeZForm() {
  const z = useZFields();
  const [zeroWcs, setZeroWcs] = useState("");
  return (
    <Form
      title="Z probe"
      blurb="Touch the probe to the surface below the spindle."
      action="Probe Z"
      valid={z.valid}
      onSubmit={() => submit({ routine: "probeZ", opts: { ...z.opts(), ...(zeroWcs !== "" ? { zeroWcs } : {}) } })}
    >
      {z.fields}
      <label className="field">
        <span className="dim small">Set work origin Z to 0 at contact</span>
        <select title="After contact, set this work origin's Z to zero (G10 L20); blank leaves offsets unchanged" value={zeroWcs} onChange={(e) => setZeroWcs(e.target.value)}>
          <option value="">Don't change offsets</option>
          {(["G54", "G55", "G56", "G57", "G58", "G59"] as const).map((w) => (
            <option key={w} value={w}>
              {workOriginName(w)} ({w})
            </option>
          ))}
        </select>
      </label>
    </Form>
  );
}

function StockLengthForm() {
  const z = useZFields();
  const [ref, setRef] = useState("");
  const r = num(ref);
  return (
    <Form
      title="Stock length"
      blurb="Probe the top of a part standing on a known reference; length = top minus reference."
      action="Measure length"
      valid={z.valid && r !== undefined}
      onSubmit={() => r !== undefined && submit({ routine: "stockLength", opts: { ...z.opts(), referenceZ: r } })}
    >
      {z.fields}
      <F label="Reference Z (machine mm)" value={ref} onChange={setRef} required />
    </Form>
  );
}

function latestTopZ(plans: ReturnType<typeof usePlanList>): number | undefined {
  let best: { at: number; v: number } | undefined;
  for (const p of plans) {
    const r = p.results["topZ"];
    if (r && typeof r.value === "number" && (!best || r.at > best.at)) best = { at: r.at, v: r.value };
  }
  return best?.v;
}

function CornerForm({ prefill }: { prefill: number | undefined }) {
  const [cx, setCx] = useState("");
  const [cy, setCy] = useState("");
  const [topDraft, setTopDraft] = useState<string | undefined>(undefined);
  const [depth, setDepth] = useState("");
  const [standoff, setStandoff] = useState("");
  const [maxTravel, setMaxTravel] = useState("");
  const [feed, setFeed] = useState("100");
  const [tip, setTip] = useState("");
  const top = topDraft ?? (prefill !== undefined ? String(prefill) : ""); // DOM input boundary
  const o = { depth: opt(depth), standoff: opt(standoff), maxTravel: opt(maxTravel), feed: opt(feed), tip: opt(tip) };
  const valid = num(cx) !== undefined && num(cy) !== undefined && num(top) !== undefined && Object.values(o).every((x) => x.ok);
  const go = () => {
    const [x, y, t] = [num(cx), num(cy), num(top)];
    if (x === undefined || y === undefined || t === undefined) return;
    submit({
      routine: "cornerXY",
      opts: {
        cornerX: x,
        cornerY: y,
        topZ: t,
        ...(o.depth.v !== undefined ? { depth: o.depth.v } : {}),
        ...(o.standoff.v !== undefined ? { standoff: o.standoff.v } : {}),
        ...(o.maxTravel.v !== undefined ? { maxTravel: o.maxTravel.v } : {}),
        ...(o.feed.v !== undefined ? { feed: o.feed.v } : {}),
        ...(o.tip.v !== undefined ? { tipRadius: o.tip.v } : {}),
      },
    });
  };
  return (
    <Form title="Corner XY" blurb="Find a corner of the stock from two side touches." action="Find corner" valid={valid} onSubmit={go}>
      <F label="Corner X (machine mm)" value={cx} onChange={setCx} required />
      <F label="Corner Y (machine mm)" value={cy} onChange={setCy} required />
      <F label="Top Z (machine mm)" value={top} onChange={setTopDraft} required hint={prefill !== undefined && topDraft === undefined ? "From the latest topZ capture" : undefined} />
      <F label="Depth below top (mm)" value={depth} onChange={setDepth} />
      <F label="Standoff (mm)" value={standoff} onChange={setStandoff} />
      <F label="Max travel (mm)" value={maxTravel} onChange={setMaxTravel} />
      <F label="Feed (mm/min)" value={feed} onChange={setFeed} />
      <F label="Tip radius (mm)" value={tip} onChange={setTip} />
    </Form>
  );
}

function Results() {
  const plans = usePlanList();
  const rows = useMemo(
    () =>
      plans
        .flatMap((p) => Object.values(p.results).map((r) => ({ r, title: p.title, key: `${p.id}:${r.name}` })))
        .sort((a, b) => b.r.at - a.r.at)
        .slice(0, 12),
    [plans],
  );
  if (rows.length === 0) return <div className="dim small">No captured results yet.</div>;
  return (
    <table className="kv">
      <tbody>
        {rows.map(({ r, title, key }) => (
          <tr key={key}>
            <th style={{ width: "6em" }}>{r.name}</th>
            <td>
              <span className="mono">{fmtValue(r.value)}</span>
              <div className="dim small">
                {new Date(r.at).toLocaleString()} · {title}
              </div>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** Probe registration (P8 / brief incident [1]): the active tool must be the probe, with a live signal. */
function ProbeStatus() {
  const probe = useStore((s) => s.probeState);
  const tool = useStore((s) => s.toolState?.tool ?? s.status?.tool?.number);
  const { link, readOnly } = useStore();
  const off = link !== "open" || readOnly;
  return (
    <fieldset className="settings-section">
      <legend>Probe</legend>
      <div className="btnrow">
        <span className="chip" title="Tool currently loaded; the probe must be the active tool">Active tool {tool === undefined ? "?" : `T${tool}`}</span>
        {probe ? (
          <>
            <span className={`v ${probe.registered ? "ok" : "bad"}`}>{probe.registered ? `${probe.which ?? ""} probe registered` : "probe not registered"}</span>
            <span className={`v ${probe.alive === true ? "ok" : probe.alive === false ? "bad" : ""}`}>
              signal {probe.alive === undefined ? "unchecked" : probe.alive ? "alive" : "dead"}
            </span>
            {probe.checkedAt !== undefined && <span className="small faint">checked {new Date(probe.checkedAt).toLocaleTimeString()}</span>}
          </>
        ) : (
          <span className="small faint">The server doesn't report probe registration yet; check the active tool before probing.</span>
        )}
      </div>
      {probe?.message && <div className="small dim">{probe.message}</div>}
      <div className="btnrow" style={{ marginTop: 8 }}>
        <button disabled={off} title={readOnly ? RO_TIP : "Tap the probe tip, then press within 10 s (M492.3). Without a recent touch the check fails and the machine alarms (12)."} onClick={() => send({ type: "probeCheck" })}>Check signal</button>
        <button disabled={off} title={readOnly ? RO_TIP : "Register the 3D probe as the active tool (M493.2 T9999)"} onClick={() => send({ type: "probeRegister", probe: "3d" })}>Register 3D probe</button>
        <button disabled={off} title={readOnly ? RO_TIP : "Register the wired probe (T0)"} onClick={() => send({ type: "probeRegister", probe: "wired" })}>Register wired probe</button>
      </div>
    </fieldset>
  );
}

export function ProbingPanel() {
  const plans = usePlanList();
  const prefill = latestTopZ(plans);
  const asked = useAsked();
  const open = plans.some(isPlanActive);
  const refused = useStore((s) => s.toasts.some((t) => t.id > asked.after && t.title.startsWith("Not started")));
  useEffect(() => {
    if (!asked.sent) return;
    if (open || refused) {
      useAsked.setState({ sent: false });
      return;
    }
    const t = setTimeout(() => useAsked.setState({ sent: false }), SENT_MS);
    return () => clearTimeout(t);
  }, [asked.sent, open, refused]);
  return (
    <div className="tab-pad probing">
      {open && asked.form === undefined && <OpenPlan />}
      <ProbeStatus />
      <ProbeZForm />
      <StockLengthForm />
      <CornerForm prefill={prefill} />
      <fieldset className="settings-section">
        <legend>Recent results</legend>
        <Results />
      </fieldset>
    </div>
  );
}
