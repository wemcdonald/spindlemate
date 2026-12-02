import { useState } from "react";
import type { Op, Process, ProcessSummary, Run, RunOrder } from "@mc/protocol";
import { useActiveRun, useProjectStore } from "../../projectStore.ts";
import { send } from "../../ws.ts";
import { TravelerView } from "./TravelerView.tsx";
import { TrendChart } from "./TrendChart.tsx";
import { fmtTime, keyValue, recordFor, toneOf } from "./runUtil.ts";
import "./run.css";

function RunBoard({ run, process }: { run: Run; process: Process | undefined }) {
  const selected = useProjectStore((s) => s.selected);
  const select = useProjectStore((s) => s.selectPiece);
  const ops: Op[] = process?.ops ?? [];
  const curPiece = run.cursor?.piece;
  const rows = Array.from({ length: run.quantity }, (_, i) => i + 1);
  // Collapse the untouched tail ("#5–9 queued") into one row.
  const firstPending = rows.find((n) => {
    const p = run.pieces.find((x) => x.pieceNo === n);
    return n !== curPiece && (!p || p.status === "pending") && n > (curPiece ?? 0);
  });
  const shown = firstPending !== undefined ? rows.filter((n) => n < firstPending) : rows;
  const queued = firstPending !== undefined ? rows.filter((n) => n >= firstPending) : [];

  return (
    <div className="rn-boardwrap">
      <table className="rn-grid">
        <thead>
          <tr>
            <th />
            {ops.map((o) => (
              <th key={o.id}>
                {o.label} · {o.title}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {shown.map((n) => {
            const piece = run.pieces.find((p) => p.pieceNo === n);
            const sel = selected?.runId === run.id && selected.piece === n;
            return (
              <tr key={n} className={sel ? "sel" : ""}>
                <td className="pn">#{n}</td>
                {ops.map((op) => {
                  const rec = recordFor(piece, op.id);
                  const isCur = run.cursor?.piece === n && run.cursor.opId === op.id;
                  let tone = toneOf(rec?.status);
                  if (isCur && tone === "pending") tone = "cur";
                  if (piece?.status === "scrapped" && tone === "pending") tone = "bad";
                  const kv = keyValue(rec, op);
                  return (
                    <td key={op.id} className={`c-${tone}`} onClick={() => select({ runId: run.id, piece: n })}>
                      {isCur && !kv.main ? (
                        <div className="v">{rec?.status === "awaiting_human" ? "waiting…" : "running…"}</div>
                      ) : (
                        <div className="v mono">{kv.main}</div>
                      )}
                      <div className="s mono">{kv.sub || (rec?.startedAt !== undefined && isCur ? fmtTime(rec.startedAt) : "")}</div>
                    </td>
                  );
                })}
              </tr>
            );
          })}
          {queued.length > 0 && (
            <tr>
              <td className="pn faint">
                #{queued[0]}
                {queued.length > 1 ? `–${queued[queued.length - 1]}` : ""}
              </td>
              <td colSpan={Math.max(ops.length, 1)} className="queued">
                {queued.length} piece{queued.length === 1 ? "" : "s"} queued
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}

function CreateRun({ onDone }: { onDone: () => void }) {
  const part = useProjectStore((s) => s.part);
  const processes = useProjectStore((s) => s.processes);
  const options = new Map<string, ProcessSummary>();
  for (const p of part?.processes ?? []) options.set(p.id, p);
  for (const p of Object.values(processes)) {
    if (p.partId === undefined || p.partId === part?.id) options.set(p.id, { id: p.id, name: p.name, version: p.version, ops: p.ops.length });
  }
  const list = [...options.values()];
  const [processId, setProcessId] = useState<string | undefined>(list[0]?.id);
  const [quantity, setQuantity] = useState("1");
  const [order, setOrder] = useState<RunOrder>("piece_major");
  const [name, setName] = useState("");
  const q = Number(quantity);
  const valid = processId !== undefined && Number.isInteger(q) && q >= 1 && q <= 999;
  const create = () => {
    if (!processId || !valid) return;
    send({ type: "runCreate", processId, quantity: q, order, name: name.trim() === "" ? undefined : name.trim() });
    onDone();
  };
  return (
    <div className="rn-form">
      {list.length === 0 ? (
        <div className="rn-empty">{part ? "This part has no process yet." : "Open a part to create a run."}</div>
      ) : (
        <>
          <label>
            <span className="rn-lbl">Process</span>
            <select className="rn-in" value={processId ?? ""} onChange={(e) => setProcessId(e.target.value)}>
              {list.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name} v{p.version} · {p.ops} ops
                </option>
              ))}
            </select>
          </label>
          <label>
            <span className="rn-lbl">Quantity</span>
            <input className="rn-in mono" inputMode="numeric" title="Number of pieces to make" value={quantity} onChange={(e) => setQuantity(e.target.value)} />
          </label>
          <label>
            <span className="rn-lbl">Order</span>
            <select className="rn-in" title="Run every op on one piece before the next, or one op across all pieces first" value={order} onChange={(e) => setOrder(e.target.value as RunOrder)}>
              <option value="piece_major">Piece by piece (all ops per piece)</option>
              <option value="op_major">Op by op (all pieces per op)</option>
            </select>
          </label>
          <label className="rn-form-wide">
            <span className="rn-lbl">Name (optional)</span>
            <input className="rn-in" value={name} placeholder="e.g. Menorah insert × 9" onChange={(e) => setName(e.target.value)} />
          </label>
          <div className="rn-actions">
            <button onClick={onDone}>Cancel</button>
            <button className="rn-primary" disabled={!valid} onClick={create}>
              Create run
            </button>
          </div>
        </>
      )}
    </div>
  );
}

export function RunPanel() {
  const run = useActiveRun();
  const runs = useProjectStore((s) => s.runs);
  const selectRun = useProjectStore((s) => s.selectRun);
  const selected = useProjectStore((s) => s.selected);
  const select = useProjectStore((s) => s.selectPiece);
  const process = useProjectStore((s) => (run ? s.processes[run.processId] : undefined));
  const [creating, setCreating] = useState(false);
  const [confirmAbort, setConfirmAbort] = useState(false);

  const all = Object.values(runs).sort((a, b) => b.createdAt - a.createdAt);
  const piece =
    run && (selected?.runId === run.id ? run.pieces.find((p) => p.pieceNo === selected.piece) : run.pieces.find((p) => p.pieceNo === run.cursor?.piece));
  const live = run !== undefined && (run.status === "active" || run.status === "paused");

  return (
    <div className="rn-panel">
      <div className="rn-toolbar">
        {all.length > 0 ? (
          <select className="rn-in" value={run?.id ?? ""} onChange={(e) => selectRun(e.target.value)} aria-label="Run">
            {all.map((r) => (
              <option key={r.id} value={r.id}>
                {r.name} · {r.status}
              </option>
            ))}
          </select>
        ) : (
          <span className="rn-lbl">No runs yet</span>
        )}
        {run && (
          <span className="rn-lbl">
            {run.order === "piece_major" ? "piece-major" : "op-major"} · v{run.processVersion}
          </span>
        )}
        <div className="rn-sp" />
        {run && run.status === "draft" && (
          <button className="rn-primary" title="Start this run" onClick={() => send({ type: "runStart", runId: run.id })}>
            Start run
          </button>
        )}
        {run?.status === "active" && <button title="Pause the run" onClick={() => send({ type: "runPause", runId: run.id })}>Pause</button>}
        {run?.status === "paused" && <button title="Resume the paused run" onClick={() => send({ type: "runStart", runId: run.id })}>Resume</button>}
        {run && live && !confirmAbort && (
          <button className="rn-danger" title="Abort the whole run (asks to confirm)" onClick={() => setConfirmAbort(true)}>
            Abort
          </button>
        )}
        {run && live && confirmAbort && (
          <>
            <span className="rn-lbl">Abort the whole run?</span>
            <button onClick={() => setConfirmAbort(false)}>No</button>
            <button
              className="rn-danger"
              onClick={() => {
                send({ type: "runAbort", runId: run.id });
                setConfirmAbort(false);
              }}
            >
              Abort run
            </button>
          </>
        )}
        <button title="Create a run: a batch of pieces through a process" onClick={() => setCreating(!creating)}>{creating ? "Close" : "New run"}</button>
      </div>

      {creating && <CreateRun onDone={() => setCreating(false)} />}

      {!run ? (
        !creating && <div className="rn-empty">No active run. Create one from a part's process.</div>
      ) : (
        <div className="rn-cols">
          <section className="rn-main">
            <div className="rn-h2">
              <h3>Run board</h3>
              <span className="rn-lbl">pieces × ops</span>
            </div>
            <RunBoard run={run} process={process} />
            <TrendChart run={run} />
          </section>
          <aside className="rn-side">
            {piece ? (
              <TravelerView run={run} piece={piece} process={process} />
            ) : (
              <div className="rn-empty">Select a piece on the board to see its traveler.</div>
            )}
            {selected && (
              <button className="rn-linkbtn" title="Stop viewing a chosen piece and follow the one being made" onClick={() => select(undefined)}>
                Follow current piece
              </button>
            )}
          </aside>
        </div>
      )}
    </div>
  );
}
