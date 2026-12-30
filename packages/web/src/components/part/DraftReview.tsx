import { SignedInput } from "../SignedInput.tsx";
import { useState } from "react";
import { shortStepLabel, stepInText, type DraftOp, type DraftQuestion, type ExpectedFeature, type Op, type ProcessDraft } from "@spindlemate/protocol";
import { useProjectStore } from "../../projectStore.ts";
import { send } from "../../ws.ts";
import { ActorChip } from "./bits.tsx";
import { noteDraftEdit } from "./draftEdits.ts";
import { answerDraft, blankHint, deleteDraftOp, draftGroups, editDraftFeature, featureBlanks, hasBlanks, moveDraftOp, pendingOps, renameDraftOp, sourceCite } from "./draftModel.ts";
import { fmtNum, opDetail, tolText } from "./stepModel.ts";
import "./part.css";

/** Apply an edit locally at once and send the whole draft to the server (`draftUpdate`). */
function update(next: ProcessDraft): void {
  noteDraftEdit(next.id);
  useProjectStore.setState((s) => ({ drafts: { ...s.drafts, [next.id]: next } }));
  send({ type: "draftUpdate", draft: next });
}

function Cites({ dop }: { dop: DraftOp }) {
  if (dop.source.length === 0) return <span className="pv-cite faint">—</span>;
  const [first, ...rest] = dop.source.map(sourceCite);
  return (
    <span className="pv-cite" title={dop.source.map((s) => sourceCite(s).title).join("\n")}>
      <b>{first?.text}</b>
      {rest.length > 0 && <span className="faint"> · {rest.map((r) => r.text).join(" · ")}</span>}
    </span>
  );
}

/** Row detail; a measure step shows its blanks as blanks. */
function detailOf(op: Op): string {
  if (op.kind !== "measure") return opDetail(op);
  return op.features
    .map((f) => {
      const b = featureBlanks(f);
      return `${b.where ? "___" : f.where || f.name} · expect ${b.nominal ? "___" : `${fmtNum(f.nominal)} ${tolText(f)}${f.unit === "deg" ? "°" : ""}`}`;
    })
    .join(" · ");
}

/** A number field that commits on blur / Enter; blank (empty) when `blank`. */
function DraftNum({ value, blank, label, onCommit, placeholder }: { value: number; blank: boolean; label: string; onCommit: (n: number) => void; placeholder: string }) {
  const [text, setText] = useState(blank ? "" : String(value));
  const commit = (raw = text) => {
    const t = raw.trim();
    const n = Number(t);
    if (t !== "" && Number.isFinite(n) && n !== value) onCommit(n);
  };
  const bad = text.trim() !== "" && !Number.isFinite(Number(text.trim()));
  return (
    <SignedInput
      className={`pv-in mono${blank && text.trim() === "" ? " pv-blank" : ""}`}
      aria-label={label}
      aria-invalid={bad || undefined}
      placeholder={placeholder}
      value={text}
      onValue={setText}
      onFlip={(v) => {
        setText(v);
        commit(v);
      }}
      onBlur={() => commit()}
      onKeyDown={(e) => e.key === "Enter" && commit()}
    />
  );
}

/**
 * Inline edit of a measure step's measurement (what and where, the expected value, ±). Blanks the
 * drafter left (___, expect 0) show as unfilled; the server re-works the Z change from them.
 */
function MeasureEdit({ draft, index, label, features }: { draft: ProcessDraft; index: number; label: string; features: ExpectedFeature[] }) {
  return (
    <div className="pv-dmeasure">
      {features.map((f, fi) => {
        const b = featureBlanks(f);
        const set = (patch: Partial<ExpectedFeature>) => update(editDraftFeature(draft, index, fi, patch));
        return (
          // remount when the server sends the feature back changed
          <div key={`${fi}:${f.name}:${f.where}:${f.nominal}:${f.tolPlus}`} className="pv-dmeasure-row">
            <label className="pv-field pv-grow">
              <span className="lbl">{b.where ? "Fill in: what you measure, where" : "What you measure, where"}</span>
              <DraftText value={b.where ? "" : f.where} blank={b.where} label={`${label}: what you measure`} placeholder={b.where ? blankHint(f.where) || "e.g. thickness at the four corners, calipers" : ""} onCommit={(where) => set({ where })} />
            </label>
            <label className="pv-field pv-dnum">
              <span className="lbl">{b.nominal ? "Fill in: expect" : "Expect"}</span>
              <DraftNum value={f.nominal} blank={b.nominal} label={`${label}: expected value`} placeholder="___" onCommit={(nominal) => set({ nominal })} />
            </label>
            <label className="pv-field pv-dnum">
              <span className="lbl">±</span>
              <DraftNum value={f.tolPlus} blank={false} label={`${label}: tolerance`} placeholder="0.02" onCommit={(t) => set({ tolPlus: t, tolMinus: t })} />
            </label>
            <label className="pv-field pv-dname">
              <span className="lbl">Name</span>
              <DraftText value={f.name} blank={false} mono label={`${label}: measurement name`} placeholder="thickness" onCommit={(name) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && set({ name })} />
            </label>
          </div>
        );
      })}
    </div>
  );
}

function DraftText({ value, blank, label, placeholder, mono, onCommit }: { value: string; blank: boolean; label: string; placeholder: string; mono?: boolean; onCommit: (v: string) => void }) {
  const [text, setText] = useState(value);
  const commit = () => {
    const t = text.trim();
    if (t !== "" && t !== value) onCommit(t);
  };
  return (
    <input
      className={`pv-in${mono ? " mono" : ""}${blank && text.trim() === "" ? " pv-blank" : ""}`}
      aria-label={label}
      placeholder={placeholder}
      value={text}
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => e.key === "Enter" && commit()}
    />
  );
}

function DraftRow({ draft, dop, index, label, waiting }: { draft: ProcessDraft; dop: DraftOp; index: number; label: string; waiting: boolean }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(dop.op.title);
  const blanks = hasBlanks(dop.op);
  const [measuring, setMeasuring] = useState(false);
  const commit = () => {
    setEditing(false);
    update(renameDraftOp(draft, index, text));
  };
  return (
    <li className={`pv-drow${dop.guess ? " guess" : ""}${waiting ? " waiting" : ""}${blanks ? " blanks" : ""}`}>
      <span className="pv-n mono">{shortStepLabel(label)}</span>
      <div className="pv-drow-t">
        {editing ? (
          <input
            className="pv-in"
            autoFocus
            aria-label={`Rename ${stepInText(label)}`}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onBlur={commit}
            onKeyDown={(e) => {
              if (e.key === "Enter") commit();
              if (e.key === "Escape") {
                e.preventDefault();
                setText(dop.op.title);
                setEditing(false);
              }
            }}
          />
        ) : (
          <button
            className="pv-drow-title"
            title="Rename"
            onClick={() => {
              setText(dop.op.title);
              setEditing(true);
            }}
          >
            {dop.op.title}
          </button>
        )}
        <small title={dop.op.notes}>{detailOf(dop.op)}</small>
        {((dop.guess && !editing) || waiting || blanks || dop.op.kind === "measure") && (
          <span className="pv-drow-flags">
            {blanks && <span className="pv-blanks">fill in the blanks below</span>}
            {dop.op.kind === "measure" && !blanks && (
              <button className="pv-guess" aria-expanded={measuring} onClick={() => setMeasuring(!measuring)}>
                {measuring ? "done" : "change the measurement"}
              </button>
            )}
            {dop.guess && !editing && (
              <button
                className="pv-guess"
                onClick={() => {
                  setText(dop.op.title);
                  setEditing(true);
                }}
              >
                my guess · rename
              </button>
            )}
            {waiting && <span className="pv-wait">depends on the question below</span>}
          </span>
        )}
      </div>
      <ActorChip op={dop.op} />
      <Cites dop={dop} />
      <span className="pv-rowacts">
        <button className="ghost small" aria-label={`Move ${stepInText(label)} up`} disabled={index === 0} onClick={() => update(moveDraftOp(draft, index, -1))}>
          ↑
        </button>
        <button className="ghost small" aria-label={`Move ${stepInText(label)} down`} disabled={index === draft.ops.length - 1} onClick={() => update(moveDraftOp(draft, index, 1))}>
          ↓
        </button>
        <button className="ghost small" aria-label={`Delete ${stepInText(label)}`} onClick={() => update(deleteDraftOp(draft, index))}>
          ✕
        </button>
      </span>
      {dop.op.kind === "measure" && (blanks || measuring) && <MeasureEdit draft={draft} index={index} label={label} features={dop.op.features} />}
    </li>
  );
}

function Question({ draft, q }: { draft: ProcessDraft; q: DraftQuestion }) {
  // The suggested option shows as the likely pick, but nothing is answered until it's clicked.
  const picked = q.answer;
  return (
    <section className={`pv-q${picked ? " answered" : ""}`} aria-label="Question">
      <p className="pv-q-text">
        <b>{q.text}</b>
        {q.detail && <span className="dim"> {q.detail}</span>}
      </p>
      <div className="pv-q-opts" role="radiogroup" aria-label={q.text}>
        {q.options.map((o) => {
          const on = picked === o.id;
          const suggested = picked === undefined && q.recommended === o.id;
          return (
            <button
              key={o.id}
              role="radio"
              aria-checked={on}
              className={`pv-opt${on ? " on" : ""}${suggested ? " suggested" : ""}`}
              onClick={() => {
                if (on) return;
                noteDraftEdit(draft.id);
                useProjectStore.setState((s) => ({ drafts: { ...s.drafts, [draft.id]: answerDraft(draft, q.id, o.id) } }));
                send({ type: "draftAnswer", draftId: draft.id, questionId: q.id, optionId: o.id });
              }}
            >
              <span className="pv-rd" aria-hidden />
              <span className="pv-opt-t">
                <b>
                  {o.label}
                  {suggested && <span className="pv-sugg">suggested</span>}
                </b>
                {o.detail && <small>{o.detail}</small>}
              </span>
            </button>
          );
        })}
      </div>
    </section>
  );
}

/**
 * The draft steps list from M3/M4 ("Draft steps · check them, change anything"): setup cards
 * with cited steps, guesses marked, the questions the drafter couldn't answer alone. Edits go to
 * the server as `draftUpdate` (the whole draft); answers as `draftAnswer`.
 */
export function DraftReview({ draft, hideLeftOut = false }: { draft: ProcessDraft; hideLeftOut?: boolean }) {
  const groups = draftGroups(draft);
  const waiting = pendingOps(draft);
  const open = draft.questions.filter((q) => q.answer === undefined).length;
  return (
    <div className="pv-draft">
      <div className="pv-draft-h">
        <span className="lbl">{draft.origin.kind === "session" ? "Becomes these steps" : "Draft steps"} · check them, change anything</span>
        <span className="sp" />
        <span className="faint small">
          {draft.ops.length} step{draft.ops.length === 1 ? "" : "s"} · {draft.setups.length} setup{draft.setups.length === 1 ? "" : "s"}
          {open > 0 ? ` · ${open} question${open === 1 ? "" : "s"}` : ""}
        </span>
      </div>
      {draft.ops.length === 0 && <p className="pv-note">No steps in this draft. Nothing in the files or the session looked like a step.</p>}
      {groups.map((g, gi) => {
        const first = g.items[0] ? draft.ops[g.items[0].index] : undefined;
        const cite = first?.source[0] ? sourceCite(first.source[0]) : undefined;
        return (
          <section key={`${g.setupId ?? "bench"}-${gi}`} className="pv-dsetup" aria-label={g.setup?.name ?? "Bench"}>
            <div className="pv-dsetup-h">
              <b>{g.setup?.name ?? "Bench · off the machine"}</b>
              {g.setup && <span className="pv-wcs">{g.setup.wcs}</span>}
              <span className="sp" />
              {cite && (
                <span className="pv-cite" title={cite.title}>
                  from <b>{cite.text}</b>
                </span>
              )}
            </div>
            {g.items.length === 0 ? (
              <p className="pv-note pv-dempty">No steps in this setup.</p>
            ) : (
              <ol className="pv-drows">
                {g.items.map(({ op, index }) => {
                  const dop = draft.ops[index];
                  return dop ? <DraftRow key={dop.op.id} draft={draft} dop={dop} index={index} label={op.label} waiting={waiting.has(dop.op.id)} /> : null;
                })}
              </ol>
            )}
          </section>
        );
      })}
      {draft.questions.map((q) => (
        <Question key={q.id} draft={draft} q={q} />
      ))}
      {!hideLeftOut && draft.leftOut.length > 0 && <p className="pv-note">Left out: {draft.leftOut.join(", ")} (they don't change the part).</p>}
    </div>
  );
}
