import { useState } from "react";
import type { DraftOp, DraftQuestion, ProcessDraft } from "@mc/protocol";
import { useProjectStore } from "../../projectStore.ts";
import { send } from "../../ws.ts";
import { ActorChip } from "./bits.tsx";
import { answerDraft, deleteDraftOp, draftGroups, moveDraftOp, pendingOps, renameDraftOp, sourceCite } from "./draftModel.ts";
import { opDetail } from "./stepModel.ts";
import "./part.css";

/** Apply an edit locally at once and send the whole draft to the server (`draftUpdate`). */
function update(next: ProcessDraft): void {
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

function DraftRow({ draft, dop, index, waiting }: { draft: ProcessDraft; dop: DraftOp; index: number; waiting: boolean }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(dop.op.title);
  const commit = () => {
    setEditing(false);
    update(renameDraftOp(draft, index, text));
  };
  return (
    <li className={`pv-drow${dop.guess ? " guess" : ""}${waiting ? " waiting" : ""}`}>
      <span className="pv-n mono">{index + 1}</span>
      <div className="pv-drow-t">
        {editing ? (
          <input
            className="pv-in"
            autoFocus
            aria-label={`Rename step ${index + 1}`}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onBlur={commit}
            onKeyDown={(e) => {
              if (e.key === "Enter") commit();
              if (e.key === "Escape") {
                e.stopPropagation();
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
        <small>{opDetail(dop.op)}</small>
        {((dop.guess && !editing) || waiting) && (
          <span className="pv-drow-flags">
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
        <button className="ghost small" aria-label={`Move step ${index + 1} up`} disabled={index === 0} onClick={() => update(moveDraftOp(draft, index, -1))}>
          ↑
        </button>
        <button className="ghost small" aria-label={`Move step ${index + 1} down`} disabled={index === draft.ops.length - 1} onClick={() => update(moveDraftOp(draft, index, 1))}>
          ↓
        </button>
        <button className="ghost small" aria-label={`Delete step ${index + 1}`} onClick={() => update(deleteDraftOp(draft, index))}>
          ✕
        </button>
      </span>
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
                {g.items.map(({ index }) => {
                  const dop = draft.ops[index];
                  return dop ? <DraftRow key={dop.op.id} draft={draft} dop={dop} index={index} waiting={waiting.has(dop.op.id)} /> : null;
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
