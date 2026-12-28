import { OpStockChips } from "../tools/StockChips.tsx";
import { useRef, useState } from "react";
import { jobTimeLeft, type Op, type PartDetail, type Process, type Run, type RunOrder, type Traveler } from "@spindlemate/protocol";
import { useProjectStore } from "../../projectStore.ts";
import { useStore } from "../../store.ts";
import { send } from "../../ws.ts";
import { RequestCard, requestForRun, requestLabel } from "../run/RequestCard.tsx";
import { fmtDur, fmtEta, keyValue, recordFor, toneOf, updatedNote } from "../run/runUtil.ts";
import { TravelerView } from "../run/TravelerView.tsx";
import { TrendChart } from "../run/TrendChart.tsx";
import { actorInfo, actorOf, cleanStreak, isBenchOp } from "./actor.ts";
import { ActorChip, KindChip, SectionTitle } from "./bits.tsx";
import type { PartSection } from "./Overview.tsx";
import { fmtNum, groupSteps, opDetail, requirementText, tolText } from "./stepModel.ts";
import { partRuns } from "./usePart.ts";
import { StepStarter } from "./RunHere.tsx";
import { Popover } from "../shell/Popover.tsx";
import "../run/run.css";

/** The run this view follows: the person's pick, else the newest active, paused, then any. */
function pickRun(list: Run[], selectedId: string | undefined): Run | undefined {
  return list.find((r) => r.id === selectedId) ?? list.find((r) => r.status === "active") ?? list.find((r) => r.status === "paused") ?? list[0];
}

function pieceOf(run: Run, n: number | undefined): Traveler | undefined {
  return n === undefined ? undefined : run.pieces.find((p) => p.pieceNo === n);
}

/** What the person does in a "you" step, and what to have ready. */
function youText(op: Op): string {
  switch (op.kind) {
    case "measure":
      return op.features.map((f) => `${f.where || f.name}; expect ${fmtNum(f.nominal)} ${tolText(f)}${f.unit === "deg" ? "°" : " mm"}`).join(". ");
    case "manual":
      return op.checklist.filter((c) => c.trim()).join("; ");
    case "check":
      return op.question;
    default:
      return opDetail(op);
  }
}

/** "~9 min", "~1 h 05 min". */
function aboutMin(ms: number): string {
  const m = Math.max(1, Math.round(ms / 60000));
  return m >= 60 ? `~${Math.floor(m / 60)} h ${String(m % 60).padStart(2, "0")} min` : `~${m} min`;
}

/** ms until the run reaches op `toIdx` on this piece, from recorded median step times. */
function msUntil(run: Run, process: Process, curIdx: number, toIdx: number, startedAt: number | undefined): number | undefined {
  let ms = 0;
  let known = false;
  for (let i = curIdx; i < toIdx; i++) {
    const o = process.ops[i];
    if (!o) continue;
    const med = run.opDurations[o.id];
    if (med === undefined) continue;
    known = true;
    ms += i === curIdx && startedAt !== undefined ? Math.max(0, med - (Date.now() - startedAt)) : med;
  }
  return known ? ms : undefined;
}

function NowCard({ run, process }: { run: Run; process: Process }) {
  const request = useProjectStore((s) => requestForRun(s.humanRequests, run.id));
  const partFiles = useProjectStore((s) => (s.part !== undefined && s.part.id === run.partId ? s.part.files : undefined));
  const progress = useStore((s) => s.status?.progress);
  const estimate = useStore((s) => s.job.estimate);
  const cursor = run.cursor;
  const curIdx = cursor ? process.ops.findIndex((o) => o.id === cursor.opId) : -1;
  const op = curIdx >= 0 ? process.ops[curIdx] : undefined;
  const piece = pieceOf(run, cursor?.piece);
  const rec = op ? recordFor(piece, op.id) : undefined;
  const setup = op ? process.setups.find((s) => s.id === op.setupId) : undefined;

  if (run.status === "draft")
    return (
      <section className="pv-now" aria-label="Now">
        <span className="lbl">Not started</span>
        <h3>{run.name}</h3>
        <p className="dim">
          {run.quantity} piece{run.quantity === 1 ? "" : "s"}, {ORDER_TEXT[run.order]}. Nothing moves until you start it, and each machine step still waits for your Start. You can start any step from the board or from Steps.
        </p>
        <div className="pv-acts left">
          <button className="primary" onClick={() => send({ type: "runStart", runId: run.id })}>
            Start run
          </button>
        </div>
      </section>
    );
  if (!op || !cursor)
    return (
      <section className="pv-now" aria-label="Now">
        <span className="lbl">{run.status === "done" ? "Run done" : run.status === "aborted" ? "Run stopped" : "Waiting"}</span>
        <h3>{run.name}</h3>
        <p className="dim">
          {run.pieces.filter((p) => p.status === "done").length} of {run.quantity} pieces done{run.pieces.some((p) => p.status === "scrapped") ? `, ${run.pieces.filter((p) => p.status === "scrapped").length} scrapped` : ""}. Each piece's traveler is below.
        </p>
      </section>
    );

  const actor = actorOf(op);
  const running = rec?.status === "running";
  const pct = running && op.kind === "cut" && progress ? Math.min(100, Math.max(0, progress.percent)) : undefined;
  const left = pct !== undefined ? jobTimeLeft(estimate, progress) : undefined;
  const started = rec !== undefined && rec.status !== "pending" && rec.status !== "blocked" && rec.status !== "ready";
  const prev = curIdx > 0 ? process.ops[curIdx - 1] : undefined;
  const prevRec = prev ? recordFor(piece, prev.id) : undefined;
  const checks = [
    ...(started ? op.requires.map((r) => `${requirementText(r, process.ops)} when it started`) : []),
    ...(prev && prevRec ? prevRec.gateResults.filter((g) => g.ok).map((g) => `Step ${curIdx}: ${g.label}${g.detail ? ` (${g.detail})` : ""}`) : []),
    ...(rec ? rec.gateResults.filter((g) => g.ok).map((g) => g.label) : []),
  ];
  const nextYouIdx = process.ops.findIndex((o, i) => i > curIdx && actorOf(o) === "you");
  const nextYou = nextYouIdx >= 0 ? process.ops[nextYouIdx] : undefined;
  const until = nextYou ? msUntil(run, process, curIdx, nextYouIdx, rec?.startedAt) : undefined;

  return (
    <section className={`pv-now${run.status === "paused" ? " paused" : ""}`} aria-label="Now">
      <span className="lbl">
        {run.status === "paused" ? "Paused" : "Now"} · piece {cursor.piece}
        {setup ? ` · ${setup.name}` : ""}
      </span>
      <h3>
        {op.title} <KindChip op={op} />
      </h3>
      <div className="pv-now-sub mono">{opDetail(op)}</div>
      <OpStockChips op={op} files={partFiles} />
      {pct !== undefined && (
        <>
          <div className="pv-bar" role="progressbar" aria-valuenow={Math.round(pct)} aria-valuemin={0} aria-valuemax={100}>
            <i style={{ width: `${pct}%` }} />
          </div>
          <div className="pv-bar-meta mono">
            <span>{pct.toFixed(0)}%</span>
            <span className="sp" />
            {left !== undefined && <span>{fmtEta(left * 1000)} left</span>}
          </div>
        </>
      )}
      {run.status === "paused" ? (
        <p className="dim">The run is paused. Resume it from the bar above when you're ready.</p>
      ) : request ? (
        <div className="pv-ask" aria-label="Your turn">
          <span className="lbl">{actor === "you" ? "Your turn" : request.kind === "start_op" ? "Ready when you are" : "Needs you"}</span>
          <RequestCard request={request} />
        </div>
      ) : running ? (
        <p className="dim">{op.kind === "cut" ? "The controller is running this file. Nothing to do until it ends; you'll get a notification." : "The controller is running this step. Nothing to do until it ends."}</p>
      ) : (
        <p className="dim">Waiting for the controller.</p>
      )}
      {checks.length > 0 && (
        <ul className="pv-checklist" aria-label="Checks that passed">
          {checks.map((c, i) => (
            <li key={i}>{c}</li>
          ))}
        </ul>
      )}
      {nextYou && nextYou.id !== op.id && (
        <div className="pv-then">
          <b>Then you{until !== undefined ? `, in ${aboutMin(until)}` : ""}:</b> <span className="pv-then-t">{nextYou.title}</span> · {youText(nextYou)}
        </div>
      )}
    </section>
  );
}

function stepState(rec: ReturnType<typeof recordFor>, isCur: boolean, isNext: boolean): { text: string; cls: string } {
  switch (rec?.status) {
    case "passed":
      return { text: `✓ ${fmtDur(rec.finishedAt !== undefined && rec.startedAt !== undefined ? rec.finishedAt - rec.startedAt : undefined)}`, cls: "done" };
    case "overridden":
      return { text: "overridden", cls: "warn" };
    case "skipped":
      return { text: "skipped", cls: "" };
    case "failed":
      return { text: "⚠ failed", cls: "bad" };
    case "running":
      return { text: "● running", cls: "cur" };
    case "awaiting_human":
      return { text: "● you", cls: "cur" };
    default:
      return isCur ? { text: "● now", cls: "cur" } : isNext ? { text: "next", cls: "nx" } : { text: "—", cls: "" };
  }
}

function StepLane({ run, process, go }: { run: Run; process: Process; go: (s: PartSection) => void }) {
  const runs = useProjectStore((s) => s.runs);
  const runList = Object.values(runs);
  const groups = groupSteps(process).filter((g) => g.items.length > 0 && g.setupId !== undefined);
  const curId = run.cursor?.opId;
  const curIdx = curId ? process.ops.findIndex((o) => o.id === curId) : -1;
  const group = groups.find((g) => g.items.some((it) => it.op.id === curId)) ?? groups[0];
  const piece = pieceOf(run, run.cursor?.piece) ?? run.pieces.find((p) => p.status === "in_progress");
  const bench = process.ops.map((op, index) => ({ op, index })).filter(({ op }) => isBenchOp(op));
  const live = run.status !== "done" && run.status !== "aborted";
  const row = ({ op, index }: { op: Op; index: number }) => {
    const rec = recordFor(piece, op.id);
    const isCur = op.id === curId;
    const st = stepState(rec, isCur, index === curIdx + 1);
    const info = actorInfo(op, cleanStreak(op.id, process.id, runList));
    return <LaneRow key={op.id} run={run} piece={piece?.pieceNo} op={op} index={index} st={st} info={info} live={live} />;
  };
  return (
    <section className="pv-lane" aria-label="Steps of this setup">
      <SectionTitle
        aside={
          <button className="ghost small" onClick={() => go("steps")}>
            Edit steps
          </button>
        }
      >
        {group?.setup ? `${group.setup.name} · ${group.setup.wcs}` : "Steps"}
      </SectionTitle>
      <ol className="pv-lrows">{(group?.items ?? []).map(row)}</ol>
      {groups.length > 1 && (
        <div className="pv-lane-other faint small">
          {groups
            .filter((g) => g !== group)
            .map((g) => `${g.setup?.name ?? "Setup"}: steps ${(g.items[0]?.index ?? 0) + 1}–${(g.items[g.items.length - 1]?.index ?? 0) + 1}`)
            .join(" · ")}
        </div>
      )}
      {bench.length > 0 && (
        <div className="pv-bench">
          <SectionTitle aside={<span className="faint small">at the bench, no machine</span>}>Bench · off the machine</SectionTitle>
          <ol className="pv-lrows">{bench.map(row)}</ol>
          <p className="pv-note">For now these come up in order with the other steps; doing them while the machine cuts isn't supported yet.</p>
        </div>
      )}
    </section>
  );
}

/** A step in the lane: click it to start it, jump the run to it ("Start here"), mark it, or redo from it. */
function LaneRow({ run, piece, op, index, st, info, live }: { run: Run; piece: number | undefined; op: Op; index: number; st: { text: string; cls: string }; info: ReturnType<typeof actorInfo>; live: boolean }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLLIElement>(null);
  const can = live && piece !== undefined && run.pieces.some((t) => t.pieceNo === piece && t.ops.some((r) => r.opId === op.id));
  return (
    <li
      ref={ref}
      className={`pv-lrow ${st.cls}${can ? " pick" : ""}`}
      {...(can
        ? {
            role: "button",
            tabIndex: 0,
            title: `${op.title}: start it, jump the run here, mark it done, or redo from it`,
            onClick: () => setOpen(!open),
            onKeyDown: (e: React.KeyboardEvent) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                setOpen(!open);
              }
            },
          }
        : {})}
    >
      <span className="pv-n mono">{index + 1}</span>
      <span className="pv-lrow-t" title={opDetail(op)}>
        {op.title}
      </span>
      <ActorChip op={op} info={info} />
      <span className="pv-lrow-s mono">{st.text}</span>
      {can && piece !== undefined && (
        <Popover anchor={ref} open={open} onClose={() => setOpen(false)} label={`${op.label} ${op.title}`} className="rhpop" align="end" arrow>
          <div className="rh" onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
            <StepStarter run={run} piece={piece} op={op} onDone={() => setOpen(false)} />
          </div>
        </Popover>
      )}
    </li>
  );
}

function PieceStrip({ run, process }: { run: Run; process: Process }) {
  const selected = useProjectStore((s) => s.selected);
  const select = useProjectStore((s) => s.selectPiece);
  const groups = groupSteps(process).filter((g) => g.setup && g.items.length > 0);
  const summary = groups
    .map((g) => {
      const n = run.pieces.filter((p) => g.items.every((it) => {
        const st = recordFor(p, it.op.id)?.status;
        return st === "passed" || st === "overridden" || st === "skipped";
      })).length;
      return n > 0 ? `${g.setup?.name ?? "setup"} done on ${n === run.quantity ? `all ${n}` : `${n} of ${run.quantity}`}` : undefined;
    })
    .filter((x): x is string => x !== undefined);
  return (
    <div className="pv-pieces">
      <span className="lbl">Pieces</span>
      <div className="pv-pieces-list">
        {Array.from({ length: run.quantity }, (_, i) => {
          const n = i + 1;
          const p = run.pieces.find((x) => x.pieceNo === n);
          const cur = run.cursor?.piece === n;
          const cls = p?.status === "done" ? "done" : p?.status === "scrapped" ? "bad" : cur ? "cur" : "";
          const sel = selected?.runId === run.id && selected.piece === n;
          return (
            <button
              key={n}
              className={`pv-piece ${cls}${sel ? " sel" : ""}`}
              aria-label={`Piece ${n}${p ? `, ${p.status.replace("_", " ")}` : ""}`}
              aria-pressed={sel}
              onClick={() => select(sel ? undefined : { runId: run.id, piece: n })}
            >
              {n}
              {p?.status === "done" ? " ✓" : p?.status === "scrapped" ? " ✕" : ""}
            </button>
          );
        })}
      </div>
      {summary.length > 0 && <span className="faint small">{summary.join(" · ")}</span>}
    </div>
  );
}

function RunBoard({ run, process }: { run: Run; process: Process }) {
  const selected = useProjectStore((s) => s.selected);
  const select = useProjectStore((s) => s.selectPiece);
  const [cell, setCell] = useState<{ piece: number; opId: string } | undefined>(undefined);
  const ops = process.ops.filter((o) => !run.scope || run.scope.includes(o.id));
  const curPiece = run.cursor?.piece;
  const rows = Array.from({ length: run.quantity }, (_, i) => i + 1);
  const cellOp = cell ? process.ops.find((o) => o.id === cell.opId) : undefined;
  const firstPending = run.order !== "piece_major" ? undefined : rows.find((n) => {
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
              <th key={o.id} title={o.title}>
                {process.ops.indexOf(o) + 1} · {o.title}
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
                    <td
                      key={op.id}
                      className={`c-${tone}${cell?.piece === n && cell.opId === op.id ? " picked" : ""}`}
                      title={`Piece ${n} · ${op.title}: click to see it and run it`}
                      onClick={() => {
                        select({ runId: run.id, piece: n });
                        setCell(cell?.piece === n && cell.opId === op.id ? undefined : { piece: n, opId: op.id });
                      }}
                    >
                      {isCur && !kv.main ? <div className="pv-cv">{rec?.status === "awaiting_human" ? "your turn" : rec?.status === "running" ? "running…" : "next"}</div> : <div className="pv-cv mono">{kv.main}</div>}
                      <div className="pv-cs mono">{kv.sub}</div>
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
                {queued.length} piece{queued.length === 1 ? "" : "s"} to go
              </td>
            </tr>
          )}
        </tbody>
      </table>
      {cell && cellOp && run.status !== "done" && run.status !== "aborted" && (
        <div className="rh-cell">
          <StepStarter run={run} piece={cell.piece} op={cellOp} onDone={() => setCell(undefined)} />
          <button className="link small" onClick={() => setCell(undefined)}>
            Close
          </button>
        </div>
      )}
    </div>
  );
}

const ORDER_TEXT: Record<RunOrder, string> = {
  piece_major: "one piece through every step, then the next",
  op_major: "each step on every piece, then the next step",
  setup_major: "every piece through each setup, then the next setup",
};

function CreateRun({ part, process, onDone }: { part: PartDetail; process: Process; onDone: () => void }) {
  const [quantity, setQuantity] = useState("1");
  // with two or more setups, change the fixture once per setup rather than once per piece
  const [order, setOrder] = useState<RunOrder>(process.setups.length >= 2 ? "setup_major" : "piece_major");
  const [name, setName] = useState("");
  const q = Number(quantity);
  const valid = Number.isInteger(q) && q >= 1 && q <= 999;
  const create = () => {
    if (!valid) return;
    send({ type: "runCreate", processId: process.id, quantity: q, order, name: name.trim() === "" ? undefined : name.trim() });
    onDone();
  };
  return (
    <form
      className="pv-card pv-newrun"
      onSubmit={(e) => {
        e.preventDefault();
        create();
      }}
    >
      <SectionTitle>New run · {process.name} v{process.version}</SectionTitle>
      <div className="pv-grid">
        <label className="pv-field">
          <span className="lbl">How many</span>
          <input className="pv-in mono" inputMode="numeric" aria-label="How many pieces" value={quantity} onChange={(e) => setQuantity(e.target.value)} aria-invalid={!valid || undefined} />
        </label>
        <label className="pv-field pv-wide">
          <span className="lbl">Order</span>
          <select className="pv-in" aria-label="Order" value={order} onChange={(e) => setOrder(e.target.value as RunOrder)}>
            <option value="setup_major">Every piece through each setup, then the next setup</option>
            <option value="piece_major">One piece through every step, then the next</option>
            <option value="op_major">Each step on every piece, then the next step</option>
          </select>
        </label>
        <label className="pv-field pv-wide">
          <span className="lbl">Name (optional)</span>
          <input className="pv-in" placeholder={`${part.name} × ${valid ? q : 8}`} value={name} onChange={(e) => setName(e.target.value)} />
        </label>
      </div>
      <p className="pv-note">Each piece gets a traveler: what ran, what was measured, which offsets changed. Nothing moves until you start the run.</p>
      <div className="pv-acts">
        <button type="button" className="ghost" onClick={onDone}>
          Cancel
        </button>
        <button className="primary" type="submit" disabled={!valid}>
          Create run
        </button>
      </div>
    </form>
  );
}

function RunControls({ run }: { run: Run }) {
  const [confirm, setConfirm] = useState(false);
  const live = run.status === "active" || run.status === "paused";
  return (
    <>
      {(run.status === "done" || run.status === "aborted") && (
        <button className="small" title="Bring this run back, paused: carry on where it stopped, or redo steps from the board" onClick={() => send({ type: "runReopen", runId: run.id })}>
          Reopen run
        </button>
      )}
      {run.status === "draft" && (
        <button className="small primary" onClick={() => send({ type: "runStart", runId: run.id })}>
          Start run
        </button>
      )}
      {run.status === "active" && (
        <button className="small" title="Pause after the current step" onClick={() => send({ type: "runPause", runId: run.id })}>
          Pause run
        </button>
      )}
      {run.status === "paused" && (
        <button className="small primary" onClick={() => send({ type: "runStart", runId: run.id })}>
          Resume
        </button>
      )}
      {live && !confirm && (
        <button className="small danger" title="Stop the whole run (asks first)" onClick={() => setConfirm(true)}>
          Stop run…
        </button>
      )}
      {live && confirm && (
        <span className="pv-confirm">
          Stop the whole run?
          <button className="small ghost" onClick={() => setConfirm(false)}>
            No
          </button>
          <button
            className="small danger"
            onClick={() => {
              send({ type: "runAbort", runId: run.id });
              setConfirm(false);
            }}
          >
            Stop run
          </button>
        </span>
      )}
    </>
  );
}

/**
 * The Part's live run, answerable from any section: what it's on, Pause / Resume / Stop, and the
 * open human request (measure inputs, checklist, align, approve…). The job strip's "Measure…"
 * opens the view on Overview, so this is where a measure request gets answered. The Runs section
 * shows the same in its Now card instead.
 */
export function RunNow({ part, process, go }: { part: PartDetail; process: Process | undefined; go: (s: PartSection) => void }) {
  const runsMap = useProjectStore((s) => s.runs);
  const requests = useProjectStore((s) => s.humanRequests);
  const processes = useProjectStore((s) => s.processes);
  const selectedRunId = useProjectStore((s) => s.selectedRunId);
  const runs = partRuns(runsMap, part.id, process?.id);
  const req = requests.find((r) => runs.some((run) => run.id === r.runId));
  const live = runs.filter((r) => r.status === "active" || r.status === "paused");
  const run = (req ? runs.find((r) => r.id === req.runId) : undefined) ?? pickRun(live, selectedRunId);
  if (!run || (run.status !== "active" && run.status !== "paused" && !req)) return null;
  const proc = processes[run.processId] ?? process;
  const curOp = run.cursor ? proc?.ops.find((o) => o.id === run.cursor?.opId) : undefined;
  const reqOp = req ? proc?.ops.find((o) => o.id === req.opId) : undefined;
  return (
    <section className={`pv-needs${run.status === "paused" ? " paused" : ""}`} aria-label={req ? "Needs you" : "Run"}>
      <div className="pv-needs-h">
        <span className="lbl">{req ? `Needs you · piece ${req.piece}` : `${run.status === "paused" ? "Paused" : "Running"} · piece ${run.cursor?.piece ?? "–"}`}</span>
        <b>{reqOp?.title ?? (req ? requestLabel(req) : (curOp?.title ?? run.name))}</b>
        <span className="faint small">
          {run.name} · {run.pieces.filter((p) => p.status === "done").length}/{run.quantity} done
        </span>
        <span className="sp" />
        <RunControls run={run} />
        <button className="link small" onClick={() => go("runs")}>
          Open the run
        </button>
      </div>
      {req && (
        <div className="pv-ask">
          <RequestCard request={req} />
        </div>
      )}
    </section>
  );
}

/** Runs section (M2): Now card, this setup's steps with who does them, the bench lane, pieces and travelers. */
export function Runs({ part, process, go }: { part: PartDetail; process: Process | undefined; go: (s: PartSection) => void }) {
  const runsMap = useProjectStore((s) => s.runs);
  const selectedRunId = useProjectStore((s) => s.selectedRunId);
  const selectRun = useProjectStore((s) => s.selectRun);
  const selected = useProjectStore((s) => s.selected);
  const processes = useProjectStore((s) => s.processes);
  const [creating, setCreating] = useState(false);
  const runs = partRuns(runsMap, part.id, process?.id);
  const run = pickRun(runs, selectedRunId);
  // the store holds the latest version of each process (a run may be pinned to an older one)
  const runProcess = run ? (processes[run.processId] ?? process) : process;

  if (!process && runs.length === 0)
    return (
      <div className="pv-empty">
        <h3>Runs need steps first</h3>
        <p>A run makes N of this Part: the controller walks each piece through the steps and keeps a traveler for it. Add the steps, then start a run.</p>
        <div className="pv-acts">
          <button className="primary" onClick={() => go("steps")}>
            Go to steps
          </button>
        </div>
      </div>
    );

  const piece = run ? (selected?.runId === run.id ? pieceOf(run, selected.piece) : pieceOf(run, run.cursor?.piece)) : undefined;
  return (
    <div className="pv-runs">
      <div className="pv-toolbar">
        {runs.length > 1 ? (
          <select className="pv-in" aria-label="Run" value={run?.id ?? ""} onChange={(e) => selectRun(e.target.value)}>
            {runs.map((r) => (
              <option key={r.id} value={r.id}>
                {r.name} · {r.status}
              </option>
            ))}
          </select>
        ) : run ? (
          <b>{run.name}</b>
        ) : null}
        {run && (
          <span className={`pv-pill ${run.status}`}>
            {run.status === "active" ? "running" : run.status} · {run.pieces.filter((p) => p.status === "done").length}/{run.quantity}
          </span>
        )}
        {run && <UpdatedPill run={run} />}
        {run && runProcess && runProcess.version > run.processVersion && (run.status === "active" || run.status === "paused" || run.status === "draft") && (
          <span className="pv-pill">
            on v{run.processVersion}, steps are v{runProcess.version}{" "}
            <button className="link small" title="Move the run to the latest steps; steps already done stay done" onClick={() => send({ type: "runAdoptProcess", runId: run.id, version: undefined })}>
              use v{runProcess.version}
            </button>
          </span>
        )}
        <span className="sp" />
        {run && <RunControls run={run} />}
        {process && (
          <button className="small" aria-expanded={creating} onClick={() => setCreating(!creating)}>
            {creating ? "Close" : "New run"}
          </button>
        )}
      </div>
      {creating && process && <CreateRun part={part} process={process} onDone={() => setCreating(false)} />}
      {!run && !creating && process && (
        <div className="pv-empty">
          <h3>No runs yet</h3>
          <p>
            A run makes several of this Part. The controller takes each piece through the {process.ops.length} steps, tells you what to do next and what to have ready, and keeps a traveler per piece so you can compare piece 4 with piece 1.
          </p>
          <div className="pv-acts">
            <button className="primary" onClick={() => setCreating(true)}>
              New run
            </button>
          </div>
        </div>
      )}
      {run && runProcess && (
        <>
          <div className="pv-run-grid">
            <NowCard run={run} process={runProcess} />
            <StepLane run={run} process={runProcess} go={go} />
          </div>
          <PieceStrip run={run} process={runProcess} />
          <details className="pv-travelers" open>
            <summary>
              <span className="lbl">Board and travelers</span>
              <span className="faint small">pieces × steps · click a cell for that piece's traveler</span>
            </summary>
            <div className="pv-trav-grid">
              <div className="pv-trav-main">
                <RunBoard run={run} process={runProcess} />
                <TrendChart run={run} />
              </div>
              <aside className="pv-trav-side">
                {piece ? <TravelerView run={run} piece={piece} process={runProcess} /> : <p className="pv-note">Pick a piece to see its traveler.</p>}
                {selected?.runId === run.id && (
                  <button className="small ghost" onClick={() => useProjectStore.getState().selectPiece(undefined)}>
                    Follow the current piece
                  </button>
                )}
              </aside>
            </div>
          </details>
        </>
      )}
    </div>
  );
}

/** "Updated to v4" for a day after the run follows an edit of its steps. */
function UpdatedPill({ run }: { run: Run }) {
  const note = updatedNote(run);
  if (!note) return null;
  return (
    <span className="pv-pill" title={note}>
      Updated to v{run.processVersion}
    </span>
  );
}
