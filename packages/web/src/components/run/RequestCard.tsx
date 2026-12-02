import { useState } from "react";
import type { ExpectedFeature, HumanRequest, OffsetDiff } from "@mc/protocol";
import { send } from "../../ws.ts";
import { isInTol, num } from "./runUtil.ts";
import "./run.css";

type Ref = { runId: string; piece: number; opId: string };

function ref(r: Ref): Ref {
  return { runId: r.runId, piece: r.piece, opId: r.opId };
}

/** Which request (if any) is waiting on the human for this run. */
export function requestForRun(requests: HumanRequest[], runId: string): HumanRequest | undefined {
  return requests.find((r) => r.runId === runId);
}

/** The inline "ask" for the current op: renders the right controls per request kind. */
export function RequestCard({ request }: { request: HumanRequest }) {
  // key resets local input state whenever the request moves to another op / round.
  const key = `${request.kind}:${request.piece}:${request.opId}:${request.kind === "align" ? request.round : ""}`;
  switch (request.kind) {
    case "start_op":
      return <StartOp key={key} r={request} />;
    case "checklist":
      return <Checklist key={key} r={request} />;
    case "measure":
      return <Measure key={key} r={request} />;
    case "approve_adjust":
      return <Approve key={key} r={request} />;
    case "align":
      return <Align key={key} r={request} />;
    case "check":
      return <Check key={key} r={request} />;
    case "gate_failed":
      return <GateFailed key={key} r={request} />;
  }
}

/** Short one-line label for the kind of request (used in headers and the phone card). */
export function requestLabel(r: HumanRequest): string {
  switch (r.kind) {
    case "start_op":
      return `Start: ${r.title}`;
    case "checklist":
      return "Checklist";
    case "measure":
      return "Measure";
    case "approve_adjust":
      return "Approve offset change";
    case "align":
      return `Align · round ${r.round}`;
    case "check":
      return "Check";
    case "gate_failed":
      return "Gate failed";
  }
}

function StartOp({ r }: { r: Extract<HumanRequest, { kind: "start_op" }> }) {
  const blocked = r.blockedBy.length > 0;
  const warned = r.warnings.length > 0;
  return (
    <div className="rn-ask rn-ask-start">
      <div className="rn-ask-main">
        <b>Ready: {r.title}</b>
        {blocked && (
          <ul className="rn-blockers">
            {r.blockedBy.map((b) => (
              <li key={b}>{b}</li>
            ))}
          </ul>
        )}
        {warned && (
          <ul className="rn-warnings" aria-label="Check before starting">
            {r.warnings.map((w) => (
              <li key={w}>{w}</li>
            ))}
          </ul>
        )}
      </div>
      <button
        className="rn-primary"
        disabled={blocked}
        title={warned ? "Start it: you've checked the points above" : undefined}
        onClick={() => send({ type: "opStart", ...ref(r), acknowledge: warned ? true : undefined })}
      >
        {warned ? "Start anyway" : "Start"}
      </button>
    </div>
  );
}

function Checklist({ r }: { r: Extract<HumanRequest, { kind: "checklist" }> }) {
  const [ticked, setTicked] = useState<Set<number>>(new Set());
  const all = ticked.size === r.items.length;
  return (
    <div className="rn-ask rn-ask-col">
      <div className="rn-checks">
        {r.items.map((it, i) => (
          <label key={it} className="rn-check">
            <input
              type="checkbox"
              checked={ticked.has(i)}
              onChange={(e) => {
                const n = new Set(ticked);
                if (e.target.checked) n.add(i);
                else n.delete(i);
                setTicked(n);
              }}
            />
            <span>{it}</span>
          </label>
        ))}
      </div>
      <button className="rn-primary" disabled={!all} onClick={() => send({ type: "opChecklistDone", ...ref(r) })}>
        Done
      </button>
    </div>
  );
}

function FeatureInput({ f, value, onChange }: { f: ExpectedFeature; value: string; onChange: (v: string) => void }) {
  const n = value.trim() === "" ? NaN : Number(value);
  const state = Number.isFinite(n) ? (isInTol(f, n) ? "ok" : "warn") : "";
  return (
    <label className={`rn-feat ${state}`}>
      <span className="rn-feat-name">
        {f.name}
        <small>{f.where}</small>
      </span>
      <span className="rn-feat-exp">
        {num(f.nominal)}
        <small>
          {" "}
          +{num(f.tolPlus)} / −{num(f.tolMinus)} {f.unit}
        </small>
      </span>
      <input
        className="rn-in mono"
        inputMode="decimal"
        placeholder={num(f.nominal)}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
    </label>
  );
}

function Measure({ r }: { r: Extract<HumanRequest, { kind: "measure" }> }) {
  const [vals, setVals] = useState<Record<string, string>>({});
  const parsed = r.features.map((f) => {
    const s = vals[f.name]?.trim();
    return s === undefined || s === "" ? undefined : Number(s);
  });
  const ready = parsed.every((v) => v !== undefined && Number.isFinite(v));
  const submit = () => {
    const values: Record<string, number> = {};
    r.features.forEach((f, i) => {
      const v = parsed[i];
      if (v !== undefined && Number.isFinite(v)) values[f.name] = v;
    });
    send({ type: "opMeasure", ...ref(r), values });
  };
  return (
    <div className="rn-ask rn-ask-col">
      <div className="rn-feats">
        {r.features.map((f) => (
          <FeatureInput key={f.name} f={f} value={vals[f.name] ?? ""} onChange={(v) => setVals({ ...vals, [f.name]: v })} />
        ))}
      </div>
      <button className="rn-primary" disabled={!ready} onClick={submit}>
        Submit
      </button>
    </div>
  );
}

function DiffRow({ d }: { d: OffsetDiff }) {
  const f = (v: number | undefined) => (v === undefined ? "—" : num(v, 3));
  return (
    <div className="rn-diff">
      <span className="rn-diff-t mono">{d.target}</span>
      <span className="rn-diff-b mono">− {f(d.before)}</span>
      <span className="rn-diff-a mono">+ {f(d.after)}</span>
    </div>
  );
}

function Approve({ r }: { r: Extract<HumanRequest, { kind: "approve_adjust" }> }) {
  return (
    <div className="rn-ask rn-ask-col">
      <div className="rn-diffs">
        {r.diff.map((d) => (
          <DiffRow key={d.target} d={d} />
        ))}
      </div>
      <button className="rn-primary" onClick={() => send({ type: "opApproveAdjust", ...ref(r) })}>
        Approve
      </button>
    </div>
  );
}

/** Tiny sparkline of error magnitude per round. */
export function Spark({ values, w = 120, h = 32 }: { values: number[]; w?: number; h?: number }) {
  if (values.length === 0) return null;
  const max = Math.max(...values, 1e-9);
  const pts = values.map((v, i) => {
    const x = values.length === 1 ? w / 2 : 4 + (i * (w - 8)) / (values.length - 1);
    const y = h - 4 - (v / max) * (h - 8);
    return [x, y] as const;
  });
  const last = pts[pts.length - 1];
  return (
    <svg className="rn-spark" viewBox={`0 0 ${w} ${h}`} width={w} height={h} aria-hidden>
      <polyline points={pts.map((p) => p.join(",")).join(" ")} fill="none" stroke="var(--dim)" strokeWidth="1.5" />
      {last && <circle cx={last[0]} cy={last[1]} r="3" fill="var(--run)" />}
    </svg>
  );
}

function Align({ r }: { r: Extract<HumanRequest, { kind: "align" }> }) {
  return (
    <div className="rn-ask rn-ask-align">
      <div className="rn-align-err">
        <span className="rn-lbl">round {r.round} error</span>
        <b className="mono">{num(r.magnitude, 3)}</b>
        {r.angleDeg !== undefined && <span className="mono rn-align-ang">@ {num(r.angleDeg, 0)}°</span>}
        <Spark values={r.trend} />
      </div>
      <div className="rn-align-instr">{r.instruction}</div>
      <div className="rn-actions">
        <button onClick={() => send({ type: "opAlignContinue", ...ref(r) })}>Measure again</button>
        <button className="rn-primary" onClick={() => send({ type: "opAlignDone", ...ref(r) })}>
          Done
        </button>
      </div>
    </div>
  );
}

function Check({ r }: { r: Extract<HumanRequest, { kind: "check" }> }) {
  return (
    <div className="rn-ask rn-ask-start">
      <div className="rn-ask-main">
        <b>{r.question}</b>
      </div>
      <div className="rn-actions">
        <button onClick={() => send({ type: "opCheckAnswer", ...ref(r), ok: false })}>No</button>
        <button className="rn-primary" onClick={() => send({ type: "opCheckAnswer", ...ref(r), ok: true })}>
          Yes
        </button>
      </div>
    </div>
  );
}

function GateFailed({ r }: { r: Extract<HumanRequest, { kind: "gate_failed" }> }) {
  const [mode, setMode] = useState<"override" | "scrap" | undefined>(undefined);
  const [reason, setReason] = useState("");
  const confirm = () => {
    if (mode === "override") send({ type: "opOverride", ...ref(r), reason: reason.trim() });
    else if (mode === "scrap") send({ type: "pieceScrap", runId: r.runId, piece: r.piece, reason: reason.trim() });
  };
  return (
    <div className="rn-ask rn-ask-col rn-ask-bad">
      <ul className="rn-blockers rn-fails">
        {r.failures.map((f) => (
          <li key={f}>{f}</li>
        ))}
      </ul>
      {mode === undefined ? (
        <div className="rn-actions">
          <button onClick={() => send({ type: "opRetry", ...ref(r) })}>Retry</button>
          <button onClick={() => setMode("override")}>Override…</button>
          <button className="rn-danger" onClick={() => setMode("scrap")}>
            Scrap piece
          </button>
        </div>
      ) : (
        <div className="rn-actions">
          <input
            className="rn-in rn-in-wide"
            autoFocus
            placeholder={mode === "override" ? "Reason for override (logged)" : "Reason for scrapping"}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
          />
          <button onClick={() => setMode(undefined)}>Cancel</button>
          <button className={mode === "scrap" ? "rn-danger" : "rn-primary"} disabled={reason.trim() === ""} onClick={confirm}>
            {mode === "override" ? "Override" : "Scrap"}
          </button>
        </div>
      )}
    </div>
  );
}
