import { useProjectStore, useActiveRun } from "../../projectStore.ts";
import { send } from "../../ws.ts";
import { RequestCard, requestForRun } from "./RequestCard.tsx";
import { fmtEta, recordFor, runEta, runProgress, statusGlyph, toneOf, updatedNote } from "./runUtil.ts";
import "./run.css";

/** Persistent strip shown while a run is active or paused. Renders nothing otherwise. */
export function ProcessBar() {
  const run = useActiveRun();
  const process = useProjectStore((s) => (run ? s.processes[run.processId] : undefined));
  const request = useProjectStore((s) => (run ? requestForRun(s.humanRequests, run.id) : undefined));
  const part = useProjectStore((s) => s.part);
  const select = useProjectStore((s) => s.selectPiece);
  if (!run || (run.status !== "active" && run.status !== "paused")) return null;

  const pieceNo = run.cursor?.piece ?? run.pieces.find((p) => p.status !== "done" && p.status !== "scrapped")?.pieceNo ?? 1;
  const piece = run.pieces.find((p) => p.pieceNo === pieceNo);
  const curOpId = run.cursor?.opId;
  const prog = runProgress(run, process);
  const eta = runEta(run, process);
  const pct = run.quantity > 0 ? Math.round(((prog.done + prog.curFrac) / run.quantity) * 100) : 0;
  const paused = run.status === "paused";
  const curIdx = process ? process.ops.findIndex((o) => o.id === curOpId) : -1;
  const nextOp = process && curIdx >= 0 ? process.ops[curIdx + 1] : undefined;
  const partName = part?.name ?? run.partId;

  return (
    <div className={`rn-pbar-wrap${paused ? " paused" : ""}`}>
      <div className="rn-pbar">
        <div className="rn-runname">
          <b>{run.name}</b>
          <span>
            {partName ? `${partName} · ` : ""}Process v{run.processVersion}
            {updatedNote(run) ? <span title={updatedNote(run)}> · updated</span> : null}
            {paused ? " · paused" : ""}
          </span>
        </div>
        <div className="rn-pbar-mid">
          <button className="rn-piece" onClick={() => select({ runId: run.id, piece: pieceNo })} title="Open traveler">
            #{pieceNo}
            <small>/{run.quantity}</small>
          </button>
          <div className="rn-ops">
            {process?.ops.map((op) => {
              const rec = recordFor(piece, op.id);
              const isCur = op.id === curOpId;
              const status = rec?.status ?? (isCur ? "running" : "pending");
              const tone = toneOf(status);
              return (
                <div key={op.id} className={`rn-op ${tone}${isCur ? " is-cur" : ""}`} title={`${op.label} · ${op.title}`}>
                  <div className="n">
                    {op.label.toUpperCase()} {statusGlyph(status)}
                    <span className="kind">{op.kind}</span>
                  </div>
                  <div className="t">{op.title}</div>
                </div>
              );
            })}
          </div>
        </div>
        <div className="rn-overall">
          <div className="rn-segs" title="One segment per piece: done, scrapped or current" style={{ gridTemplateColumns: `repeat(${Math.max(run.quantity, 1)}, 1fr)` }}>
            {Array.from({ length: run.quantity }, (_, i) => {
              const p = run.pieces.find((x) => x.pieceNo === i + 1);
              const cls = p?.status === "done" ? "d" : p?.status === "scrapped" ? "x" : i + 1 === pieceNo ? "c" : "";
              const style = cls === "c" ? { ["--frac" as string]: `${Math.round(prog.curFrac * 100)}%` } : undefined;
              return <i key={i} className={cls} style={style} />;
            })}
          </div>
          <div className="rn-meta">
            <span>
              {prog.done} done · {pct}%
            </span>
            <span>{eta ? `~${fmtEta(eta.remainingMs)} left` : ""}</span>
          </div>
        </div>
      </div>

      <div className="rn-phone-next">
        <span className="rn-lbl">Piece {pieceNo}/{run.quantity}</span>
        {process && curIdx >= 0 && process.ops[curIdx] && (
          <b>
            {process.ops[curIdx].label} · {process.ops[curIdx].title}
          </b>
        )}
      </div>

      {request ? (
        <div className="rn-request">
          <RequestCard request={request} />
        </div>
      ) : (
        <div className="rn-askline">
          <span>
            {paused ? "Run paused" : curOpId && process ? `${process.ops[curIdx]?.label ?? curOpId} running` : "Waiting"}
          </span>
          <div className="rn-sp" />
          {nextOp && <span className="rn-lbl rn-next">next: {nextOp.label} {nextOp.title}</span>}
          {paused ? (
            <button title="Resume the paused run" onClick={() => send({ type: "runStart", runId: run.id })}>Resume</button>
          ) : (
            <button title="Pause the run" onClick={() => send({ type: "runPause", runId: run.id })}>Pause run</button>
          )}
        </div>
      )}
    </div>
  );
}
