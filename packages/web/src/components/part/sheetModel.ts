/**
 * Draft sheet model (M3/M4): the session span (which timeline rows are in it, a click moving its
 * nearest end, shift-click ranges), the sheet's header / footer copy, and the copilot's starter
 * note. Pure; unit-tested.
 */
import type { PartSummary, ProcessDraft, ScannedFile, SessionItem } from "@spindlemate/protocol";
import { clock, sourceCite } from "./draftModel.ts";

export interface Span {
  from: number;
  to: number;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

// ---------------------------------------------------------------------------
// The session span
// ---------------------------------------------------------------------------

export function inSpan(item: { at: number }, span: Span | undefined): boolean {
  return span !== undefined && item.at >= span.from && item.at <= span.to;
}

export function sameSpan(a: Span | undefined, b: Span | undefined): boolean {
  return a === b || (a !== undefined && b !== undefined && a.from === b.from && a.to === b.to);
}

/** First and last row index inside the span (undefined when none is). */
function ends(items: readonly SessionItem[], span: Span | undefined): { first: number; last: number } | undefined {
  let first = -1;
  let last = -1;
  items.forEach((it, i) => {
    if (!inSpan(it, span)) return;
    if (first < 0) first = i;
    last = i;
  });
  return first < 0 ? undefined : { first, last };
}

/**
 * A plain click on row `index`'s checkbox. Outside the span: the nearest end moves to the row (the
 * rows between join). Inside: the nearer end moves just past it, so the row and the rows beyond it
 * on that side drop out. The span never ends up empty (unticking the only row does nothing).
 * Rows that share a time move together: a span is a time range.
 */
export function clickRow(items: readonly SessionItem[], span: Span | undefined, index: number): Span | undefined {
  const row = items[index];
  if (!row) return span;
  const e = ends(items, span);
  if (!span || !e) return { from: row.at, to: row.at };
  if (index < e.first) return { from: row.at, to: span.to };
  if (index > e.last) return { from: span.from, to: row.at };
  let next: Span;
  if (index - e.first <= e.last - index) {
    const after = items.find((it, i) => i > index && it.at > row.at);
    if (!after) return span;
    next = { from: after.at, to: span.to };
  } else {
    let before: SessionItem | undefined;
    for (let i = index - 1; i >= 0 && !before; i--) if (items[i]!.at < row.at) before = items[i];
    if (!before) return span;
    next = { from: span.from, to: before.at };
  }
  return next.from <= next.to && items.some((it) => inSpan(it, next)) ? next : span;
}

/** Shift-click: the span becomes every row from `anchor` to `index` (either order). */
export function rangeRows(items: readonly SessionItem[], anchor: number, index: number): Span | undefined {
  const a = items[anchor];
  const b = items[index];
  if (!a || !b) return undefined;
  return { from: Math.min(a.at, b.at), to: Math.max(a.at, b.at) };
}

/** Where a shift-click range starts when nothing was clicked yet: the span's nearer end. */
export function defaultAnchor(items: readonly SessionItem[], span: Span | undefined, index: number): number {
  const e = ends(items, span);
  if (!e) return index;
  return Math.abs(index - e.first) <= Math.abs(index - e.last) ? e.first : e.last;
}

/** Rows in the span that the steps leave out (jogs, reads): listed under "Show". */
export function leftOutRows(d: ProcessDraft): SessionItem[] {
  const sel = d.selection;
  return (d.timeline ?? []).filter((it) => it.minor && inSpan(it, sel));
}

// ---------------------------------------------------------------------------
// Header and footer copy
// ---------------------------------------------------------------------------

export function sheetTitle(d: ProcessDraft): string {
  return d.origin.kind === "session" ? "Save today as steps" : d.origin.kind === "repo" ? "New Part from a repo" : "New Part";
}

/** Files the controller itself adds to an imported repo: not "found" there. */
const OWN_FILES = new Set(["part.yaml"]);

/** The scanned files that came with the repo (not the controller's own part.yaml). */
export function repoFiles(d: ProcessDraft): ScannedFile[] {
  return (d.found?.files ?? []).filter((f) => !OWN_FILES.has(f.path));
}

/**
 * "github.com/you/motor-mount": no scheme, no .git, no user. A long local path keeps its last two
 * folders ("…/parts/bracket").
 */
export function shortUrl(url: string): string {
  const s = url
    .trim()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//i, "")
    .replace(/^[^@/]+@/, "")
    .replace(/^([^/:]+):(?!\d)/, "$1/")
    .replace(/\.git\/?$/, "")
    .replace(/\/+$/, "");
  const parts = s.split("/");
  return s.startsWith("/") && parts.length > 4 ? `…/${parts.slice(-2).join("/")}` : s;
}

function dayText(at: number, now: number): string {
  const d = new Date(at);
  const n = new Date(now);
  if (d.toDateString() === n.toDateString()) return "today";
  const y = new Date(now - 24 * 3600_000);
  if (d.toDateString() === y.toDateString()) return "yesterday";
  return d.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" });
}

/** The line under the title: "github.com/you/motor-mount · main · 9 files", "today, 09:58–11:03". */
export function sourceLine(d: ProcessDraft, parts: readonly PartSummary[], now = Date.now()): string {
  if (d.origin.kind === "session") {
    const s = d.selection ?? d.origin;
    return `${dayText(s.from, now)}, ${clock(s.from)}–${clock(s.to)}`;
  }
  if (d.origin.kind === "repo") {
    const id = d.origin.partId;
    const p = parts.find((x) => x.id === id);
    const where = p?.origin.kind === "git" ? [shortUrl(p.origin.url), p.origin.branch] : [p?.name ?? id];
    const n = d.found ? repoFiles(d).length : undefined;
    return [...where, n !== undefined ? plural(n, "file") : undefined].filter(Boolean).join(" · ");
  }
  return "";
}

/** Distinct files the steps run (a session draft copies these into the new Part). */
export function cutFiles(d: ProcessDraft): string[] {
  return [...new Set(d.ops.flatMap((o) => (o.op.kind === "cut" ? [o.op.file] : [])))];
}

/** What pressing Save writes, as text with `code` spans for file and branch names. */
export function savesText(d: ProcessDraft, opts: { hasBrief: boolean; processFile?: string | undefined; briefFile?: string | undefined } = { hasBrief: false }): string {
  const proc = `\`${opts.processFile ?? "process.yaml"}\``;
  if (d.origin.kind === "repo") {
    const files = opts.hasBrief ? proc : `${proc} and \`${opts.briefFile ?? "PART.md"}\``;
    return `Saving writes ${files} to the \`controller\` branch. Nothing runs until you start a run; every step can be edited later.`;
  }
  const n = cutFiles(d).length;
  const copies = n === 0 ? "a new Part with these steps" : `a new Part with copies of ${n === 1 ? "this file" : `these ${n} files`}`;
  return `Saving makes ${copies}, its steps in ${proc}. Nothing runs until you start a run.`;
}

/** "12 jog moves and a $# read" */
export function listText(items: readonly string[]): string {
  if (items.length <= 1) return items[0] ?? "";
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

export function leftOutText(d: ProcessDraft): string | undefined {
  if (d.leftOut.length === 0) return undefined;
  // jogs and reads don't change the part; other items say why they were left out themselves
  const harmless = d.leftOut.every((l) => /\b(jog|read)s?\b/.test(l));
  return `Left out: ${listText(d.leftOut)}${harmless ? " (they don't change the part)" : ""}.`;
}

/** Scanned files by what the left column shows them as. */
export function foundGroups(d: ProcessDraft): { programs: ScannedFile[]; models: ScannedFile[]; other: ScannedFile[] } {
  const files = repoFiles(d);
  const readme = d.found?.readme?.path;
  return {
    programs: files.filter((f) => f.kind === "gcode" || f.kind === "probe-gcode"),
    models: files.filter((f) => f.kind === "model"),
    other: files.filter((f) => (f.kind === "doc" || f.kind === "other") && f.path !== readme),
  };
}

/** Large files the scan didn't read (Git LFS pointers, G-code too big to read). */
export function notFetched(f: ScannedFile): boolean {
  return f.notes.some((n) => /not fetched/i.test(n));
}

function minutes(sec: number | undefined): string | undefined {
  if (sec === undefined) return undefined;
  if (sec < 60) return `${Math.max(1, Math.round(sec))} s`;
  const m = Math.round(sec / 60);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
}

/** The line under a file card: tools, WCS, time, stock, then the scan's notes. */
export function fileFacts(f: ScannedFile): string {
  if (notFetched(f)) return f.notes.join(" · ");
  if (f.kind === "probe-gcode") return f.notes.join(" · ");
  if (f.kind === "model") return f.notes.join(" · ") || "model";
  // tool notes ("T1 Ø6 flat") say more than the bare numbers
  const toolNotes = f.notes.filter((n) => /^T\d+\b/.test(n));
  const tools = toolNotes.length ? toolNotes.join(", ") : f.tools.map((t) => `T${t}`).join(", ");
  const rest = f.notes.filter((n) => !/^T\d+\b/.test(n) && !/^toolpaths: |^origin: |^Z -?\d/.test(n));
  return [tools || undefined, f.wcs.join(" ") || undefined, minutes(f.estimatedSec), f.stock, ...rest].filter(Boolean).join(" · ");
}

// ---------------------------------------------------------------------------
// The copilot's starter note (built from the draft; no model call)
// ---------------------------------------------------------------------------

export interface Starter {
  lead: string;
  unsure: string[];
  tail: string;
}

function cutName(text: string): string | undefined {
  return /^Played (\S+)/.exec(text)?.[1];
}

/** What the copilot says when a draft sheet opens: what it read, and what it wasn't sure of. */
export function draftStarter(d: ProcessDraft): Starter {
  const unsure: string[] = [];
  d.ops.forEach((o, i) => {
    if (!o.guess) return;
    const src = o.source[0];
    const from = src ? (src.text ? ` from ${sourceCite(src).text} ("${src.text.length > 60 ? `${src.text.slice(0, 57)}…` : src.text}")` : ` from ${sourceCite(src).text}`) : "";
    unsure.push(`Step ${i + 1}, "${o.op.title}", is my guess${from}. Rename it or change it if that's wrong.`);
  });
  for (const q of d.questions) if (q.answer === undefined) unsure.push(q.text);
  const steps = `${plural(d.ops.length, "step")} in ${plural(d.setups.length, "setup")}`;
  if (d.origin.kind === "session") {
    const sel = d.selection;
    const tl = d.timeline ?? [];
    const next = sel ? tl.find((it) => it.at > sel.to && it.kind === "file") : undefined;
    const again = next && /piece 2\?/.test(next.detail ?? "") ? cutName(next.text) : undefined;
    const span = sel ? `I selected ${clock(sel.from)} to ${clock(sel.to)}${again ? `, everything up to where ${again} starts again, which looks like piece 2` : ""}` : "I read your session";
    return {
      lead: `${span}. It becomes ${steps}. Tick or untick rows on the left if the span is wrong.`,
      unsure,
      tail: unsure.length ? "Tell me what you did, or what to change." : "Tell me what to change, in plain words.",
    };
  }
  const programs = (d.found?.files ?? []).filter((f) => f.kind === "gcode" || f.kind === "probe-gcode").length;
  const rd = d.found?.readme;
  const fromWhat = [rd ? `${rd.path}${rd.heading ? `'s "${rd.heading}" section` : ""}` : undefined, programs ? `the ${plural(programs, "G-code file")}` : undefined].filter(Boolean).join(" and ");
  return {
    lead: `I drafted ${steps}${fromWhat ? ` from ${fromWhat}` : ""}. Each step shows where it came from.`,
    unsure,
    tail: "Ask about the draft, or tell me what to change in plain words.",
  };
}

export function unsureHead(n: number): string {
  return n === 1 ? "One thing I wasn't sure of:" : n === 2 ? "Two things I wasn't sure of:" : `${n} things I wasn't sure of:`;
}
