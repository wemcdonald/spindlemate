import { jobTimeLeft, type HumanRequest, type JobState, type LibraryFile, type MachineStatus, type Op, type Process, type Run, type Setup } from "@spindlemate/protocol";
import { isJobActive } from "../../gate.ts";

/** What the job strip says about plain jobs and Part runs. Pure (unit-tested). */

export interface Loaded {
  /** the library file, when the job or preview is one */
  file: LibraryFile | undefined;
  name: string;
  /** a job is running (or uploading, paused, at a tool change) with this file */
  active: boolean;
}

const base = (p: string): string => p.split("/").pop() ?? p;

/** The running job's file, else the file previewed on the bed. */
export function loadedFile(job: JobState, previewId: string | undefined, library: readonly LibraryFile[]): Loaded | undefined {
  if (isJobActive(job.phase)) {
    const file = job.libraryId !== undefined ? library.find((f) => f.id === job.libraryId) : undefined;
    const name = file?.name ?? (job.path !== undefined ? base(job.path) : undefined);
    if (name !== undefined) return { file, name, active: true };
  }
  if (previewId === undefined) return undefined;
  const file = library.find((f) => f.id === previewId);
  return file ? { file, name: file.name, active: false } : undefined;
}

/** "<1 min", "~24 min", "~1 h 42 min" */
export function fmtMinutes(sec: number | undefined): string {
  if (sec === undefined || !Number.isFinite(sec) || sec < 0) return "";
  if (sec < 60) return "<1 min";
  const m = Math.round(sec / 60);
  const h = Math.floor(m / 60);
  return h > 0 ? `~${h} h ${m % 60} min` : `~${m} min`;
}

/** "T1 · T3", "T1 · T3 +2"; undefined when the file doesn't change tools. */
export function toolsText(tools: readonly number[]): string | undefined {
  if (tools.length === 0) return undefined;
  const shown = tools.slice(0, 3).map((t) => `T${t}`);
  return tools.length > 3 ? `${shown.join(" · ")} +${tools.length - 3}` : shown.join(" · ");
}

export interface JobProgress {
  pct: number;
  /** seconds left: from the file's estimate at the current line, else from the pace so far */
  remainingSec: number | undefined;
  label: string;
}

export function jobProgress(job: JobState, status: MachineStatus | undefined): JobProgress {
  if (job.phase === "uploading" && job.upload && job.upload.total > 0) {
    const pct = Math.min(100, (job.upload.sent / job.upload.total) * 100);
    return { pct, remainingSec: undefined, label: `sending ${pct.toFixed(0)}%` };
  }
  const p = status?.progress;
  if (!p) return { pct: 0, remainingSec: undefined, label: job.phase === "starting" ? "starting" : "" };
  const pct = Math.min(100, Math.max(0, p.percent));
  const remainingSec = jobTimeLeft(job.estimate, p);
  return { pct, remainingSec, label: `${pct.toFixed(0)}%` };
}

// ---------------------------------------------------------------------------
// Part runs
// ---------------------------------------------------------------------------

/** Steps where the person does the work (or answers), as opposed to the machine. */
export function isHumanOp(op: Op): boolean {
  return op.kind === "manual" || op.kind === "measure" || op.kind === "align" || (op.kind === "check" && op.method === "human");
}

/** The piece the run is on: its cursor, else the first unfinished piece. */
export function currentPiece(run: Run): number {
  return run.cursor?.piece ?? run.pieces.find((p) => p.status !== "done" && p.status !== "scrapped")?.pieceNo ?? 1;
}

export interface SetupPill {
  id: string;
  label: string;
  state: "done" | "current" | "pending";
}

/** "Setup 1 · Vise", unless the name already says "Setup …". */
export function setupLabel(s: Setup, i: number): string {
  return /^setup\b/i.test(s.name.trim()) ? s.name : `Setup ${i + 1} · ${s.name}`;
}

/** Setups in order, marked done / current / pending by where the run's cursor is. */
export function setupPills(run: Run, process: Process): SetupPill[] {
  const curOp = run.cursor ? process.ops.find((o) => o.id === run.cursor?.opId) : undefined;
  const curIdx = curOp?.setupId !== undefined ? process.setups.findIndex((s) => s.id === curOp.setupId) : -1;
  return process.setups.map((s, i) => {
    let state: SetupPill["state"] = "pending";
    if (run.status === "done") state = "done";
    else if (curIdx >= 0) state = i < curIdx ? "done" : i === curIdx ? "current" : "pending";
    return { id: s.id, label: setupLabel(s, i), state };
  });
}

export interface NextHuman {
  title: string;
  /** the person is needed right now */
  now: boolean;
  /** ms until then, when every step in between has a timing */
  inMs: number | undefined;
}

const LIVE: readonly string[] = ["running", "awaiting_human", "ready"];

/**
 * The person's next step in the run: a request open now, else the next manual / measure / align /
 * human-check op after the cursor (wrapping to the next piece), with the time until it from the
 * run's per-op median durations.
 */
export function nextHumanStep(run: Run, process: Process | undefined, requests: readonly HumanRequest[], now: number): NextHuman | undefined {
  const req = requests.find((r) => r.runId === run.id);
  if (req) {
    const title = req.kind === "start_op" ? req.title : (process?.ops.find((o) => o.id === req.opId)?.title ?? req.opId);
    return { title, now: true, inMs: 0 };
  }
  if (!process || !run.cursor || (run.status !== "active" && run.status !== "paused")) return undefined;
  const ops = process.ops;
  const curIdx = ops.findIndex((o) => o.id === run.cursor?.opId);
  if (curIdx < 0) return undefined;
  const piece = run.pieces.find((p) => p.pieceNo === run.cursor?.piece);
  const cur = ops[curIdx];
  const rec = piece?.ops.find((o) => o.opId === cur?.id);
  if (cur && isHumanOp(cur) && rec && LIVE.includes(rec.status)) return { title: cur.title, now: true, inMs: 0 };

  let known = true;
  const dur = (op: Op): number => {
    const d = run.opDurations[op.id];
    if (d === undefined || d <= 0) known = false;
    return d ?? 0;
  };
  // what's left of the current step
  let ms = 0;
  if (cur) {
    const d = dur(cur);
    ms += rec?.startedAt !== undefined && rec.status === "running" ? Math.max(0, d - (now - rec.startedAt)) : d;
  }
  const morePieces = run.pieces.some((p) => p.pieceNo !== run.cursor?.piece && p.status !== "done" && p.status !== "scrapped") || run.quantity > run.pieces.length;
  const order = [...ops.slice(curIdx + 1), ...(morePieces ? ops.slice(0, curIdx + 1) : [])];
  for (const op of order) {
    if (isHumanOp(op)) return { title: op.title, now: false, inMs: known ? ms : undefined };
    ms += dur(op);
  }
  return undefined;
}

export type SegmentState = "done" | "current" | "failed" | "skipped" | "pending";

export interface OpSegment {
  opId: string;
  label: string;
  title: string;
  state: SegmentState;
  /** the first op of a new setup (draw a gap before it) */
  newSetup: boolean;
  /** how it got done or skipped ("Done by copilot plan …", an override reason) */
  note: string | undefined;
}

/** The current piece's steps, in process order, with how far each got (for the Now bar's progress). */
export function opSegments(run: Run, process: Process): OpSegment[] {
  const pieceNo = currentPiece(run);
  const piece = run.pieces.find((p) => p.pieceNo === pieceNo);
  const ops = run.scope ? process.ops.filter((o) => run.scope?.includes(o.id)) : process.ops;
  let prevSetup: string | undefined;
  return ops.map((o, i) => {
    const rec = piece?.ops.find((r) => r.opId === o.id);
    let state: SegmentState = "pending";
    if (rec?.status === "passed" || rec?.status === "overridden") state = "done";
    else if (rec?.status === "skipped") state = "skipped";
    else if (rec?.status === "failed") state = "failed";
    else if (rec?.status === "running" || rec?.status === "awaiting_human" || run.cursor?.opId === o.id) state = "current";
    const newSetup = i > 0 && o.setupId !== prevSetup;
    prevSetup = o.setupId;
    return { opId: o.id, label: o.label, title: o.title, state, newSetup, note: rec?.note };
  });
}
