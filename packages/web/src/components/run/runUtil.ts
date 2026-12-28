import type { ExpectedFeature, Op, OpRecord, OpStatus, Process, Run, Traveler } from "@spindlemate/protocol";

export function num(n: number, digits = 3): string {
  const s = n.toFixed(digits);
  return s.includes(".") ? s.replace(/0+$/, "").replace(/\.$/, "") : s;
}

/** 14:02 style (m:ss) or 1:02:03 for an hour or more. */
export function fmtDur(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return "";
  const total = Math.round(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const ss = String(s).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

/** "5 h 50 m" / "42 m" */
export function fmtEta(ms: number): string {
  const mins = Math.max(0, Math.round(ms / 60000));
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return h > 0 ? `${h} h ${String(m).padStart(2, "0")} m` : `${m} m`;
}

export function fmtTime(ts: number | undefined): string {
  if (ts === undefined) return "";
  return new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

export function recordFor(piece: Traveler | undefined, opId: string): OpRecord | undefined {
  return piece?.ops.find((o) => o.opId === opId);
}

export function opDuration(rec: OpRecord | undefined): number | undefined {
  if (!rec || rec.startedAt === undefined || rec.finishedAt === undefined) return undefined;
  return rec.finishedAt - rec.startedAt;
}

export type Tone = "done" | "cur" | "warn" | "bad" | "pending";

export function toneOf(status: OpStatus | undefined): Tone {
  switch (status) {
    case "passed":
      return "done";
    case "running":
    case "awaiting_human":
    case "ready":
      return "cur";
    case "overridden":
      return "warn";
    case "failed":
      return "bad";
    default:
      return "pending";
  }
}

export function statusGlyph(status: OpStatus | undefined): string {
  switch (status) {
    case "passed":
      return "✓";
    case "running":
    case "awaiting_human":
    case "ready":
      return "●";
    case "failed":
    case "overridden":
      return "⚠";
    case "skipped":
      return "–";
    default:
      return "○";
  }
}

export function opIndex(process: Process | undefined, opId: string): number {
  return process ? process.ops.findIndex((o) => o.id === opId) : -1;
}

export function opTitle(process: Process | undefined, opId: string): string {
  return process?.ops.find((o) => o.id === opId)?.title ?? opId;
}

export function featureOf(op: Op | undefined): ExpectedFeature[] {
  if (!op) return [];
  if (op.kind === "measure") return op.features;
  if (op.kind === "cut") return op.expect;
  return [];
}

export function isInTol(f: ExpectedFeature, v: number): boolean {
  return v >= f.nominal - f.tolMinus - 1e-9 && v <= f.nominal + f.tolPlus + 1e-9;
}

/** Short, human value for a board cell: the most telling number the op produced. */
export function keyValue(rec: OpRecord | undefined, op: Op | undefined): { main: string; sub: string } {
  if (!rec) return { main: "", sub: "" };
  const dur = fmtDur(opDuration(rec));
  if (rec.measurements.length > 0) {
    const m = rec.measurements[0];
    if (m) {
      const dev = m.value - m.nominal;
      const unit = op?.kind === "measure" && op.features[0]?.unit === "deg" ? "°" : "";
      return { main: `${num(m.value, 2)}${unit}`, sub: `${dev >= 0 ? "+" : "-"}${num(Math.abs(dev), 2)}${m.ok ? "" : " ⚠"}` };
    }
  }
  if (rec.rounds.length > 0) {
    const last = rec.rounds[rec.rounds.length - 1];
    if (last) return { main: `e ${num(last.magnitude, 2)}`, sub: `${rec.rounds.length - 1} tap${rec.rounds.length - 1 === 1 ? "" : "s"}` };
  }
  if (rec.ran) return { main: dur, sub: rec.ran.path.split("/").pop() ?? "" };
  const first = Object.entries(rec.values)[0];
  if (first) return { main: `${first[0]} ${num(first[1], 2)}`, sub: dur };
  return { main: dur, sub: "" };
}

/** Pieces done / total, and the fraction of ops passed on the in-progress piece. */
export function runProgress(run: Run, process: Process | undefined): { done: number; total: number; curFrac: number } {
  const done = run.pieces.filter((p) => p.status === "done" || p.status === "scrapped").length;
  const cur = run.cursor ? run.pieces.find((p) => p.pieceNo === run.cursor?.piece) : undefined;
  const nOps = process?.ops.length ?? 0;
  const passed = cur ? cur.ops.filter((o) => o.status === "passed" || o.status === "overridden").length : 0;
  return { done, total: run.quantity, curFrac: nOps > 0 ? passed / nOps : 0 };
}

/** Remaining time from per-op median durations; undefined when we have no timings yet. */
export function runEta(run: Run, process: Process | undefined): { remainingMs: number; perPieceMs: number } | undefined {
  if (!process) return undefined;
  const perOp = process.ops.map((o) => run.opDurations[o.id] ?? 0);
  const perPieceMs = perOp.reduce((a, b) => a + b, 0);
  if (perPieceMs <= 0) return undefined;
  let remaining = 0;
  for (let n = 1; n <= run.quantity; n++) {
    const p = run.pieces.find((x) => x.pieceNo === n);
    if (p?.status === "done" || p?.status === "scrapped") continue;
    process.ops.forEach((o, i) => {
      const rec = recordFor(p, o.id);
      if (rec && (rec.status === "passed" || rec.status === "overridden" || rec.status === "skipped")) return;
      remaining += perOp[i] ?? 0;
    });
  }
  return { remainingMs: remaining, perPieceMs };
}

/** Trend data: for each measured feature, one point per piece that has it. */
export interface TrendPoint {
  piece: number;
  value: number;
  ok: boolean;
}
export interface Trend {
  feature: string;
  nominal: number;
  tolMinus: number;
  tolPlus: number;
  points: TrendPoint[];
}

export function runTrends(run: Run): Trend[] {
  const map = new Map<string, Trend>();
  for (const piece of run.pieces) {
    for (const rec of piece.ops) {
      for (const m of rec.measurements) {
        let t = map.get(m.feature);
        if (!t) {
          t = { feature: m.feature, nominal: m.nominal, tolMinus: m.tolMinus, tolPlus: m.tolPlus, points: [] };
          map.set(m.feature, t);
        }
        t.points.push({ piece: piece.pieceNo, value: m.value, ok: m.ok });
      }
    }
  }
  return [...map.values()];
}

export function stockSummary(kind: string | undefined): string {
  return kind ?? "none";
}

/** How long "Updated to vN" stays on a run after it follows a process edit. */
const UPDATED_SHOWN_MS = 24 * 3600_000;

/** "Updated to v4 (was v3) at 14:05 …" while the run's last version move is recent; undefined otherwise. */
export function updatedNote(run: Run, now = Date.now()): string | undefined {
  const f = run.followed;
  if (!f || now - f.at > UPDATED_SHOWN_MS || run.status === "done" || run.status === "aborted") return undefined;
  return `Updated to v${run.processVersion} (was v${f.from}) at ${fmtTime(f.at)}: the steps were edited. Steps already done stay done; the rest use the new steps.`;
}
