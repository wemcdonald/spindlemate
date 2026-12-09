import { useEffect, useRef, useState } from "react";
import type { Op, OpRecord, Process, Run, Setup } from "@mc/protocol";
import { opCheckKey, useProjectStore } from "../../projectStore.ts";
import { showPartSection } from "../../ui.ts";
import { send } from "../../ws.ts";
import { Popover } from "../shell/Popover.tsx";
import { partRuns } from "./usePart.ts";

/**
 * Running steps your way: "Run" on a step and "Run setup" on a setup (Steps view), and the step
 * starter shared with the run board. Any step can start; the server says what it assumes
 * (out of order, tool, setup on the machine, work origin, values reused from another piece or run)
 * and Will confirms. Without an open run, a short run of just that step or setup starts, reusing the
 * last values earlier steps recorded.
 */

const MACHINE: ReadonlySet<Op["kind"]> = new Set(["cut", "probe", "align"]);
const DONE: ReadonlySet<OpRecord["status"]> = new Set(["passed", "skipped", "overridden"]);

/** The newest open (active, paused or draft) run of this process. */
export function useOpenRun(process: Process | undefined): Run | undefined {
  const runs = useProjectStore((s) => s.runs);
  if (!process) return undefined;
  return partRuns(runs, process.partId, process.id).find((r) => r.status === "active" || r.status === "paused" || r.status === "draft");
}

const recOf = (run: Run, piece: number, opId: string): OpRecord | undefined => run.pieces.find((t) => t.pieceNo === piece)?.ops.find((r) => r.opId === opId);

/** Short words for where a piece is with a step. */
export function stepState(run: Run, piece: number, opId: string): string {
  const t = run.pieces.find((x) => x.pieceNo === piece);
  if (t?.status === "scrapped") return "scrapped";
  const r = recOf(run, piece, opId);
  if (!r) return "not in this run";
  if (run.cursor?.piece === piece && run.cursor.opId === opId && r.status !== "running") return "current";
  switch (r.status) {
    case "passed":
      return "done";
    case "awaiting_human":
      return "your turn";
    default:
      return r.status.replace("_", " ");
  }
}

/** Ask the server what starting this step now assumes; the answer lands in the store. */
function useOpCheck(runId: string, piece: number, opId: string) {
  const key = opCheckKey(runId, piece, opId);
  const run = useProjectStore((s) => s.runs[runId]);
  const check = useProjectStore((s) => s.opChecks[key]);
  const stamp = `${run?.updatedAt ?? 0}`;
  useEffect(() => {
    send({ type: "opCheck", runId, piece, opId });
  }, [runId, piece, opId, stamp]);
  return check;
}

/** One step on one piece of an open run: what it assumes, and the button that starts it (or moves the run to it). */
export function StepStarter({ run, piece, op, onDone }: { run: Run; piece: number; op: Op; onDone?: (() => void) | undefined }) {
  const check = useOpCheck(run.id, piece, op.id);
  const rec = recOf(run, piece, op.id);
  const running = rec?.status === "running";
  const isCur = run.cursor?.piece === piece && run.cursor.opId === op.id;
  const machine = MACHINE.has(op.kind);
  const blocked = check?.blockedBy ?? [];
  const warnings = check?.warnings ?? [];
  const verb = machine ? (op.kind === "cut" ? "Start the cut" : "Start") : isCur ? "It's the current step" : "Go to this step";
  const go = () => {
    const ack = warnings.length > 0 ? true : undefined;
    if (machine) send({ type: "opStart", runId: run.id, piece, opId: op.id, acknowledge: ack });
    else send({ type: "opGoto", runId: run.id, piece, opId: op.id, acknowledge: ack });
    onDone?.();
  };
  return (
    <div className="rh-starter">
      <div className="rh-starter-h">
        <b>
          Piece {piece} · {op.label} {op.title}
        </b>
        <span className="rn-lbl">{stepState(run, piece, op.id)}</span>
      </div>
      {check === undefined && <p className="rh-note faint">Checking…</p>}
      {blocked.length > 0 && (
        <ul className="rn-blockers">
          {blocked.map((b) => (
            <li key={b}>{b}</li>
          ))}
        </ul>
      )}
      {warnings.length > 0 && (
        <ul className="rn-warnings" aria-label="Check before starting">
          {warnings.map((w) => (
            <li key={w}>{w}</li>
          ))}
        </ul>
      )}
      {check !== undefined && warnings.length === 0 && blocked.length === 0 && !running && <p className="rh-note faint">Nothing to check: it's ready.</p>}
      <div className="btnrow">
        <button className="primary small" disabled={check === undefined || blocked.length > 0 || running || (!machine && isCur)} onClick={go}>
          {running ? "Running…" : warnings.length > 0 && !(!machine && isCur) ? `${verb} anyway` : verb}
        </button>
        {op.kind === "cut" && <span className="rh-note faint">Its preflight runs first; a failed check stops it.</span>}
      </div>
      {!running && !(rec && DONE.has(rec.status)) && <MarkStep run={run} piece={piece} op={op} onDone={onDone} />}
    </div>
  );
}

/** Done some other way, or not needed: record it on the piece without running it, and the run moves on. */
function MarkStep({ run, piece, op, onDone }: { run: Run; piece: number; op: Op; onDone?: (() => void) | undefined }) {
  const [note, setNote] = useState("");
  const mark = (status: "passed" | "skipped") => {
    send({ type: "opMark", runId: run.id, piece, opId: op.id, status, note: note.trim() || undefined });
    onDone?.();
  };
  return (
    <div className="rh-mark">
      <span className="lbl">Done another way, or not needed?</span>
      <input className="small" value={note} placeholder="What was done (optional)" aria-label="What was done" maxLength={300} onChange={(e) => setNote(e.target.value)} />
      <div className="btnrow">
        <button className="small" title="Record this step as done on this piece; the run moves on" onClick={() => mark("passed")}>
          Mark done
        </button>
        <button className="small" title="Leave this step out on this piece; the run moves on" onClick={() => mark("skipped")}>
          Skip
        </button>
      </div>
    </div>
  );
}

function ShortRun({ process, opIds, what, onDone }: { process: Process; opIds: string[]; what: string; onDone: () => void }) {
  const [qty, setQty] = useState("1");
  const n = Math.floor(Number(qty));
  const ok = Number.isFinite(n) && n >= 1 && n <= 999;
  const multiSetup = new Set(process.ops.filter((o) => opIds.includes(o.id)).map((o) => o.setupId)).size > 1;
  return (
    <div className="rh-short">
      <p className="rh-note">No run is open. Start a short run with only {what}.</p>
      <p className="rh-note faint">Values from earlier steps are reused from the last run that recorded them. Before a machine step starts you'll see which, and from when.</p>
      <label className="rh-qty">
        Pieces <input inputMode="numeric" aria-label="Pieces" value={qty} onChange={(e) => setQty(e.target.value)} />
      </label>
      <div className="btnrow">
        <button
          className="primary small"
          disabled={!ok}
          onClick={() => {
            send({ type: "runCreate", processId: process.id, quantity: n, order: multiSetup ? "setup_major" : "piece_major", name: undefined, scope: opIds, start: true });
            showPartSection("runs");
            onDone();
          }}
        >
          Start a short run
        </button>
      </div>
    </div>
  );
}

/** "Run" on a step row: in the open run (pick the piece), or a short run of just this step. */
export function RunStepButton({ op, process, disabled }: { op: Op; process: Process; disabled: string | undefined }) {
  const [open, setOpen] = useState(false);
  const btn = useRef<HTMLButtonElement>(null);
  const run = useOpenRun(process);
  return (
    <>
      <button ref={btn} className="ghost small rh-run" aria-label={`Run step ${op.label}: ${op.title}`} disabled={disabled !== undefined} title={disabled ?? `Run ${op.title}${run ? ` in "${run.name}"` : " in a short run"}`} onClick={() => setOpen(!open)}>
        ▶ Run
      </button>
      <Popover anchor={btn} open={open} onClose={() => setOpen(false)} label={`Run ${op.title}`} className="rhpop" align="end" arrow>
        {run ? <PiecePick run={run} op={op} onDone={() => setOpen(false)} /> : <ShortRun process={process} opIds={[op.id]} what={`this step (${op.label} ${op.title})`} onDone={() => setOpen(false)} />}
      </Popover>
    </>
  );
}

function PiecePick({ run, op, onDone }: { run: Run; op: Op; onDone: () => void }) {
  const pieces = run.pieces.filter((t) => t.status !== "scrapped").map((t) => t.pieceNo);
  const firstOpen = pieces.find((n) => {
    const r = recOf(run, n, op.id);
    return r !== undefined && !DONE.has(r.status);
  });
  const [piece, setPiece] = useState<number>(firstOpen ?? pieces[0] ?? 1);
  return (
    <div className="rh">
      <span className="lbl">In "{run.name}": which piece?</span>
      <div className="rh-pieces" role="group" aria-label="Piece">
        {pieces.map((n) => (
          <button key={n} className={`small rh-piece ${piece === n ? "on" : ""}`} aria-pressed={piece === n} onClick={() => setPiece(n)}>
            #{n}
            <small>{stepState(run, n, op.id)}</small>
          </button>
        ))}
      </div>
      <StepStarter run={run} piece={piece} op={op} onDone={onDone} />
    </div>
  );
}

/** "Run setup" on a setup header: keep the open run on this setup for the chosen pieces, or a short run of it. */
export function RunSetupButton({ setup, process, disabled }: { setup: Setup; process: Process; disabled: string | undefined }) {
  const [open, setOpen] = useState(false);
  const btn = useRef<HTMLButtonElement>(null);
  const run = useOpenRun(process);
  const ops = process.ops.filter((o) => o.setupId === setup.id);
  return (
    <>
      <button ref={btn} className="small rh-run-setup" disabled={disabled !== undefined || ops.length === 0} title={disabled ?? `Run every step of ${setup.name}`} onClick={() => setOpen(!open)}>
        ▶ Run setup
      </button>
      <Popover anchor={btn} open={open} onClose={() => setOpen(false)} label={`Run ${setup.name}`} className="rhpop" align="end" arrow>
        {run ? (
          <FocusPick run={run} setup={setup} ops={ops} onDone={() => setOpen(false)} />
        ) : (
          <ShortRun process={process} opIds={ops.map((o) => o.id)} what={`${setup.name} (${ops.length} step${ops.length === 1 ? "" : "s"})`} onDone={() => setOpen(false)} />
        )}
      </Popover>
    </>
  );
}

function FocusPick({ run, setup, ops, onDone }: { run: Run; setup: Setup; ops: Op[]; onDone: () => void }) {
  const live = run.pieces.filter((t) => t.status !== "scrapped");
  const needs = (n: number) => ops.some((o) => {
    const r = recOf(run, n, o.id);
    return r !== undefined && !DONE.has(r.status);
  });
  const [chosen, setChosen] = useState<Set<number>>(new Set(live.filter((t) => needs(t.pieceNo)).map((t) => t.pieceNo)));
  const toggle = (n: number) => {
    const next = new Set(chosen);
    if (next.has(n)) next.delete(n);
    else next.add(n);
    setChosen(next);
  };
  const list = [...chosen].sort((a, b) => a - b);
  return (
    <div className="rh">
      <span className="lbl">In "{run.name}": {setup.name} on which pieces?</span>
      <div className="rh-pieces" role="group" aria-label="Pieces">
        {live.map((t) => (
          <button key={t.pieceNo} className={`small rh-piece ${chosen.has(t.pieceNo) ? "on" : ""}`} aria-pressed={chosen.has(t.pieceNo)} onClick={() => toggle(t.pieceNo)}>
            #{t.pieceNo}
            <small>{needs(t.pieceNo) ? "to do" : "done"}</small>
          </button>
        ))}
      </div>
      <p className="rh-note faint">The run's next steps stay in {setup.name} until these pieces have done it, then it carries on in its order. Each step still asks what it always asks.</p>
      <div className="btnrow">
        <button
          className="primary small"
          disabled={list.length === 0}
          onClick={() => {
            send({ type: "runFocus", runId: run.id, setupId: setup.id, pieces: list });
            showPartSection("runs");
            onDone();
          }}
        >
          Run {setup.name} on {list.length === 1 ? `piece ${list[0]}` : `${list.length} pieces`}
        </button>
      </div>
    </div>
  );
}
