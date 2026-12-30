/**
 * What both drafters share: op builders, source refs, the server-side context a draft carries
 * (file copies for save, what each question's answer changes), the shared-WCS question, the
 * answer transforms, and assembling a draft into a Process.
 *
 * Answers are idempotent: applying an option first undoes what the question's other options did,
 * so a person can change their mind.
 */
import { randomUUID } from "node:crypto";
import { withStepLabels, type AdjustOp, type CutOp, type DraftOp, type DraftQuestion, type ManualOp, type MeasureOp, type Op, type PlanInput, type Process, type ProbeOp, type ProcessDraft, type Requirement, type Setup, type SourceRef, type WcsSlot } from "@spindlemate/protocol";
import { issueLine, routineIssues, sharedWcsIssues, validateProcess } from "../projects/process.js";
import { fmt, freeSlot, rewriteWcsLine, signed } from "./gcodeText.js";

// ---------------------------------------------------------------------------
// Server-side draft context
// ---------------------------------------------------------------------------

/** Where a file the saved Part needs comes from (repo path -> bytes). */
export type FileSource =
  | { kind: "library"; libraryId: string; md5: string; name: string; rewrite: { from: WcsSlot; to: WcsSlot } | undefined }
  /** A controller copy of a file already in the repo. */
  | { kind: "repo"; path: string; rewrite: { from: WcsSlot; to: WcsSlot } };

export type QuestionCtx =
  | {
      kind: "shared_wcs";
      slot: WcsSlot;
      /** The setup that keeps the slot, then the later setups that share it. */
      first: string;
      later: string[];
      /** own_wcs: the slot each later setup moved to, the file and plan each op had before. */
      moved: Record<string, WcsSlot>;
      origFiles: Record<string, string>;
      origPlans: Record<string, PlanInput>;
      /** restore: zeroing ops added for setups that had none. */
      added: string[];
    }
  | {
      kind: "offset";
      /** The placeholder op id; answers reuse it (measure) and add `adjustId`. */
      baseId: string;
      adjustId: string;
      /** Op the answer's ops go after (undefined = start of the setup). */
      afterId: string | undefined;
      setupId: string | undefined;
      at: number;
      /** Offset change seen (after - before), mm, on `axis`. */
      delta: number;
      axis: "X" | "Y" | "Z";
      /** Adjust target: "wcs.Z" (the setup's slot) or an explicit slot. */
      target: string;
      feature: string;
      line: string;
    }
  | { kind: "adjust_amount"; opId: string };

export interface DraftCtx {
  files: Record<string, FileSource>;
  questions: Record<string, QuestionCtx>;
  drafter: "heuristic" | "copilot";
}

export interface Drafted {
  draft: ProcessDraft;
  ctx: DraftCtx;
}

export function newCtx(): DraftCtx {
  return { files: {}, questions: {}, drafter: "heuristic" };
}

export function newDraftId(): string {
  return `draft-${randomUUID().slice(0, 8)}`;
}

// ---------------------------------------------------------------------------
// Builders
// ---------------------------------------------------------------------------

export const src = {
  readme: (path: string, line: number, text: string): SourceRef => ({ kind: "readme", path, line, at: undefined, text: short(text) }),
  file: (path: string): SourceRef => ({ kind: "file", path, line: undefined, at: undefined, text: undefined }),
  header: (path: string, line: number, text: string): SourceRef => ({ kind: "header", path, line, at: undefined, text: short(text) }),
  session: (at: number, text: string): SourceRef => ({ kind: "session", path: undefined, line: undefined, at, text: short(text) }),
  copilot: (text: string): SourceRef => ({ kind: "copilot", path: undefined, line: undefined, at: undefined, text: short(text) }),
  user: (text: string): SourceRef => ({ kind: "user", path: undefined, line: undefined, at: undefined, text: short(text) }),
};

export function short(s: string, max = 120): string {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

const base = (id: string, setupId: string | undefined, title: string, requires: Requirement[] = [], notes: string | undefined = undefined) => ({
  id,
  label: "", // numbered by position once it's in a draft (labelDraft)
  title: short(title, 80),
  setupId,
  requires,
  passIf: [],
  notes,
});

export const IDLE_HOMED: Requirement[] = [{ kind: "idle" }, { kind: "homed" }];

export function manualOp(id: string, setupId: string | undefined, title: string, checklist: string[], notes?: string): ManualOp {
  return { ...base(id, setupId, title, [], notes), kind: "manual", checklist: checklist.length ? checklist.map((c) => short(c, 200)) : [short(title, 200)] };
}

export function cutOp(id: string, setupId: string | undefined, title: string, file: string, requires: Requirement[], notes?: string): CutOp {
  return { ...base(id, setupId, title, requires, notes), kind: "cut", file, segment: undefined, expect: [] };
}

export function probePlanOp(id: string, setupId: string | undefined, title: string, plan: PlanInput, notes?: string): ProbeOp {
  return { ...base(id, setupId, title, [...IDLE_HOMED, { kind: "probe_registered", probe: "3d" }], notes), kind: "probe", routine: undefined, params: undefined, plan, outputs: {} };
}

export function probeZOp(id: string, setupId: string | undefined, title: string, wcs: WcsSlot, maxDepth: number, notes?: string): ProbeOp {
  return {
    ...base(id, setupId, title, [...IDLE_HOMED, { kind: "probe_registered", probe: "3d" }], notes),
    kind: "probe",
    routine: "probeZ",
    params: { maxDepth, zeroWcs: wcs },
    plan: undefined,
    outputs: {},
  };
}

export function measureOp(id: string, setupId: string | undefined, title: string, feature: { name: string; where: string; nominal: number; tol: number }, notes?: string): MeasureOp {
  return { ...base(id, setupId, title, [], notes), kind: "measure", features: [{ name: feature.name, where: feature.where, nominal: feature.nominal, tolMinus: feature.tol, tolPlus: feature.tol, unit: "mm" }] };
}

export function adjustOp(id: string, setupId: string | undefined, title: string, target: string, expr: string, label: string, notes?: string): AdjustOp {
  return { ...base(id, setupId, title, [], notes), kind: "adjust", changes: [{ target, expr, label }] };
}

export function setup(id: string, name: string, wcs: WcsSlot, fixtureId: string | undefined = undefined): Setup {
  return { id, name, fixtureId, wcs, stock: undefined, clearanceZ: undefined, model: undefined };
}

export function dop(op: Op, source: SourceRef[], guess = false): DraftOp {
  return { op, source, guess };
}

/** A free opN id between the ops at `index - 1` and `index` (op45 between op40 and op50). */
export function idBetween(ops: DraftOp[], index: number): string {
  const used = new Set(ops.map((o) => o.op.id));
  const num = (i: number) => Number(/^op_?(\d+)$/i.exec(ops[i]?.op.id ?? "")?.[1] ?? NaN);
  const lo = Number.isFinite(num(index - 1)) ? num(index - 1) : 0;
  const hi = Number.isFinite(num(index)) ? num(index) : lo + 10;
  for (let n = lo + Math.max(1, Math.floor((hi - lo) / 2)); n < hi; n++) if (!used.has(`op${n}`)) return `op${n}`;
  let n = Math.max(0, ...ops.map((_, i) => num(i)).filter(Number.isFinite)) + 1;
  while (used.has(`op${n}`)) n++;
  return `op${n}`;
}

// ---------------------------------------------------------------------------
// Assemble / validate
// ---------------------------------------------------------------------------

export function toProcess(d: ProcessDraft, partId: string | undefined): Process {
  return withStepLabels({ id: partId ? `${partId}:main` : "main", partId, name: d.name, version: 0, setups: d.setups.map((s) => ({ ...s })), ops: d.ops.map((o) => o.op) });
}

/** Number the draft's steps by where they are now (A1, A2, B1), as the saved process will. */
export function labelDraft(d: ProcessDraft): void {
  const labelled = toProcess(d, undefined).ops;
  d.ops = d.ops.map((o, i) => ({ ...o, op: labelled[i] ?? o.op }));
}

/** Problems that would stop the draft saving (empty = it validates). */
export function draftIssues(d: ProcessDraft): string[] {
  try {
    const proc = toProcess(d, undefined);
    const routines = routineIssues(proc);
    if (routines.length) return routines.map(issueLine);
    validateProcess(proc);
    return [];
  } catch (e) {
    const issues = (e as { issues?: unknown }).issues;
    return Array.isArray(issues) ? issues.map(String) : [(e as Error).message];
  }
}

// ---------------------------------------------------------------------------
// Shared WCS slot question (M3 3)
// ---------------------------------------------------------------------------

const ordinal = (setups: Setup[], id: string) => setups.findIndex((s) => s.id === id) + 1;

/** Does this setup zero its slot before its first cut (the rule validateProcess enforces)? */
export function setupZeroesBeforeCut(d: ProcessDraft, setupId: string): boolean {
  const s = d.setups.find((x) => x.id === setupId);
  if (!s) return true;
  const probe: Setup = { ...s, id: "__first", name: "first" };
  return sharedWcsIssues({ id: "x", partId: undefined, name: "x", version: 0, setups: [probe, s], ops: d.ops.map((o) => o.op) }).length === 0;
}

/** Add a question for each WCS slot that several setups share (none if already asked). */
export function addSharedWcsQuestions(x: Drafted): void {
  const { draft, ctx } = x;
  const bySlot = new Map<WcsSlot, Setup[]>();
  for (const s of draft.setups) bySlot.set(s.wcs, [...(bySlot.get(s.wcs) ?? []), s]);
  for (const [slot, setups] of bySlot) {
    if (setups.length < 2) continue;
    const qid = `q-wcs-${slot.toLowerCase()}`;
    if (draft.questions.some((q) => q.id === qid)) continue;
    const [first, ...later] = setups as [Setup, ...Setup[]];
    const used = new Set(draft.setups.map((s) => s.wcs));
    const targets: WcsSlot[] = [];
    for (const _ of later) {
      const t = freeSlot([...used, ...targets]);
      if (t) targets.push(t);
    }
    const n = (s: Setup) => `setup ${ordinal(draft.setups, s.id)}`;
    const laterNames = later.map(n).join(" and ");
    const missing = later.filter((s) => !setupZeroesBeforeCut(draft, s.id));
    const firstCut = (s: Setup) => draft.ops.find((o) => o.op.setupId === s.id && o.op.kind === "cut")?.op.title;
    const detail = missing.length
      ? `${missing.map((s) => `${cap(n(s))} doesn't zero ${slot} before ${firstCut(s) ? `'${firstCut(s)}'` : "it starts"}`).join("; ")}, so I'd add a Z touch there.`
      : `${cap(laterNames)} already zero${later.length === 1 ? "es" : ""} ${slot} before cutting.`;
    const opIds = draft.ops.filter((o) => later.some((s) => s.id === o.op.setupId) && (o.op.kind === "cut" || o.op.kind === "probe" || o.op.kind === "adjust")).map((o) => o.op.id);
    draft.questions.push({
      id: qid,
      text: `${setups.length === 2 ? "Both setups" : `Setups ${setups.map((s) => ordinal(draft.setups, s.id)).join(", ")}`} zero on ${slot}. Shall I keep each setup's zero right when you switch setups? Then you don't re-check ${slot} by hand.`,
      detail,
      opIds,
      options: [
        { id: "restore", label: "Yes, restore per setup", detail: `Each setup sets ${slot} itself before it cuts${missing.length ? ` (I add a guessed Z touch to ${missing.map(n).join(" and ")})` : ""}.` },
        ...(targets.length === later.length
          ? [{ id: "own_wcs", label: `Give ${laterNames} ${later.length === 1 ? "its" : "their"} own WCS (${targets.join(", ")})`, detail: `I save copies of ${laterNames}'s files that use ${targets.join("/")} instead of ${slot} (code only, comments untouched), and ${later.length === 1 ? "its" : "their"} probe steps zero ${targets.join("/")}.` }]
          : []),
        { id: "leave", label: `Leave ${slot} alone`, detail: `Both stay on ${slot} as the files say; you check the zero yourself when you switch.` },
      ],
      recommended: "restore",
      answer: undefined,
    });
    ctx.questions[qid] = { kind: "shared_wcs", slot, first: first.id, later: later.map((s) => s.id), moved: {}, origFiles: {}, origPlans: {}, added: [] };
  }
}

function cap(s: string): string {
  return s ? s[0]!.toUpperCase() + s.slice(1) : s;
}

function copyPath(path: string, slot: WcsSlot): string {
  const m = /^(.*?)(\.[^./]+)?$/.exec(path)!;
  return `${m[1]}.${slot.toLowerCase()}${m[2] ?? ""}`;
}

function rewritePlan(p: PlanInput, from: WcsSlot, to: WcsSlot): PlanInput {
  const swap = (s: string) => s.replace(new RegExp(`\\b${from}\\b`, "g"), to);
  return { ...p, summary: swap(p.summary), steps: p.steps.map((s) => ({ ...s, description: swap(s.description), gcode: s.gcode.map((g) => rewriteWcsLine(g, from, to)), ...(s.capture?.kind === "wcs" && s.capture.wcs === from ? { capture: { ...s.capture, wcs: to } } : {}) })) };
}

function retarget(op: Op, from: WcsSlot, to: WcsSlot): Op {
  const requires = op.requires.map((r) => (r.kind === "wcs_active" && r.wcs === from ? { ...r, wcs: to } : r));
  if (op.kind === "probe" && op.params && op.params["zeroWcs"] === from) return { ...op, requires, params: { ...op.params, zeroWcs: to } };
  if (op.kind === "adjust") return { ...op, requires, changes: op.changes.map((c) => ({ ...c, target: c.target.replace(new RegExp(`^(set:)?${from}\\.`, "i"), (_m, s: string | undefined) => `${s ?? ""}${to}.`) })) };
  return { ...op, requires };
}

function undoOwnWcs(x: Drafted, q: Extract<QuestionCtx, { kind: "shared_wcs" }>): void {
  for (const [setupId, to] of Object.entries(q.moved)) {
    const s = x.draft.setups.find((v) => v.id === setupId);
    if (s) s.wcs = q.slot;
    for (const d of x.draft.ops) {
      if (d.op.setupId !== setupId) continue;
      const orig = q.origFiles[d.op.id];
      if (d.op.kind === "cut" && orig !== undefined) {
        delete x.ctx.files[d.op.file];
        d.op = { ...d.op, file: orig };
      }
      const plan = q.origPlans[d.op.id];
      if (d.op.kind === "probe" && plan) d.op = { ...d.op, plan };
      d.op = retarget(d.op, to, q.slot);
    }
  }
  q.moved = {};
  q.origFiles = {};
  q.origPlans = {};
}

function removeAdded(x: Drafted, q: Extract<QuestionCtx, { kind: "shared_wcs" }>): void {
  x.draft.ops = x.draft.ops.filter((o) => !q.added.includes(o.op.id));
  q.added = [];
}

function applySharedWcs(x: Drafted, qq: DraftQuestion, q: Extract<QuestionCtx, { kind: "shared_wcs" }>, option: string): void {
  undoOwnWcs(x, q);
  removeAdded(x, q);
  if (option === "restore") {
    for (const setupId of q.later) {
      if (setupZeroesBeforeCut(x.draft, setupId)) continue;
      const firstCut = x.draft.ops.findIndex((o) => o.op.setupId === setupId && o.op.kind === "cut");
      const at = firstCut >= 0 ? firstCut : x.draft.ops.length;
      const id = idBetween(x.draft.ops, at);
      const op = probeZOp(id, setupId, `Zero ${q.slot} on the new side`, q.slot, 80, `My guess: a Z touch at the current XY, so this setup doesn't cut on the previous setup's ${q.slot}. Jog over the part first; check the depth.`);
      x.draft.ops.splice(at, 0, dop(op, [src.user(`Answer: ${qq.options.find((o) => o.id === option)?.label ?? option}`)], true));
      q.added.push(id);
    }
  } else if (option === "own_wcs") {
    const used = new Set(x.draft.setups.map((s) => s.wcs));
    for (const setupId of q.later) {
      const to = freeSlot(used);
      if (!to) throw new Error("No free WCS slot left (G54-G59 are all used)");
      used.add(to);
      q.moved[setupId] = to;
      const s = x.draft.setups.find((v) => v.id === setupId);
      if (s) s.wcs = to;
      for (const d of x.draft.ops) {
        if (d.op.setupId !== setupId) continue;
        if (d.op.kind === "cut") {
          const from = d.op.file;
          const copy = copyPath(from, to);
          const known = x.ctx.files[from];
          x.ctx.files[copy] = known?.kind === "library" ? { ...known, rewrite: { from: q.slot, to } } : { kind: "repo", path: known?.kind === "repo" ? known.path : from, rewrite: { from: q.slot, to } };
          q.origFiles[d.op.id] = from;
          d.op = { ...d.op, file: copy, notes: [d.op.notes, `Controller copy of ${from} with ${q.slot} changed to ${to} in the code.`].filter(Boolean).join(" ") };
        }
        if (d.op.kind === "probe" && d.op.plan) {
          q.origPlans[d.op.id] = d.op.plan;
          d.op = { ...d.op, plan: rewritePlan(d.op.plan, q.slot, to) };
        }
        d.op = retarget(d.op, q.slot, to);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Offset question (M4 3): "Where did 0.15 come from?"
// ---------------------------------------------------------------------------

function applyOffset(x: Drafted, q: Extract<QuestionCtx, { kind: "offset" }>, option: string): void {
  const ops = x.draft.ops;
  const mine = new Set([q.baseId, q.adjustId]);
  let at = ops.findIndex((o) => mine.has(o.op.id));
  x.draft.ops = ops.filter((o) => !mine.has(o.op.id));
  if (at < 0) at = q.afterId === undefined ? 0 : x.draft.ops.findIndex((o) => o.op.id === q.afterId) + 1;
  at = Math.max(0, Math.min(at, x.draft.ops.length));
  const amount = fmt(Math.abs(q.delta), 3);
  const dir = q.delta < 0 ? "Lower" : "Raise";
  const time = clock(q.at);
  const s = [src.session(q.at, q.line)];
  const outOnce = `the ${q.axis} change at ${time} (only that once)`;
  x.draft.leftOut = x.draft.leftOut.filter((l) => l !== outOnce);
  if (option === "measured") {
    const m = measureOp(q.baseId, q.setupId, `Measure ${q.feature}`, { name: q.feature, where: `___ what you measured before changing ${q.axis} at ${time}`, nominal: 0, tol: 0.02 }, "Fill in what it should be (expect ___); you type the reading each time.");
    const a = adjustOp(q.adjustId, q.setupId, `${dir === "Lower" ? "Lower" : "Raise"} ${q.axis} by what's over`, q.target, offsetExpr(q.baseId, q.feature, 0, q.axis), `${q.axis} − (${q.feature} − expected)`, `Worked out from the reading (at ${time} it was ${signed(q.delta)} mm). Shown before it's applied.`);
    x.draft.ops.splice(at, 0, dop(m, s, true), dop(a, s, false));
  } else if (option === "fixed") {
    const a = adjustOp(q.baseId, q.setupId, `${dir} ${q.axis} ${amount} mm`, q.target, fmt(q.delta, 4), `${dir.toLowerCase()} ${q.axis} ${amount} mm (fixed)`, "The same every time; applied after asking.");
    x.draft.ops.splice(at, 0, dop(a, s, false));
  } else if (option === "once") {
    x.draft.leftOut.push(outOnce);
  } else throw new Error(`Unknown option ${option}`);
}

/** Z delta = −(reading − expected): lower by what's over. */
export function offsetExpr(measureId: string, feature: string, nominal: number, _axis: string): string {
  return `-(${measureId}.${feature} - ${fmt(nominal, 4)})`;
}

/**
 * Keep answer-made adjust expressions in step with their measure op (the person fills in the
 * expected value in the step editor). Returns problems that should stop a save.
 */
export function syncDerived(x: Drafted): string[] {
  labelDraft(x.draft);
  const problems: string[] = [];
  for (const [qid, q] of Object.entries(x.ctx.questions)) {
    if (q.kind !== "offset") continue;
    const qq = x.draft.questions.find((v) => v.id === qid);
    if (qq?.answer !== "measured") continue;
    const m = x.draft.ops.find((o) => o.op.id === q.baseId)?.op;
    const a = x.draft.ops.find((o) => o.op.id === q.adjustId);
    if (!m || m.kind !== "measure" || !a || a.op.kind !== "adjust") continue;
    const f = m.features[0];
    if (!f) continue;
    a.op = { ...a.op, changes: a.op.changes.map((c, i) => (i === 0 ? { ...c, expr: offsetExpr(m.id, f.name, f.nominal, q.axis) } : c)) };
    if (f.nominal === 0 || f.where.includes("___")) problems.push(`${m.label} (${m.title}): say what you measure and what it should be (the ___ blanks), so the Z change can be worked out from it.`);
  }
  return problems;
}

// ---------------------------------------------------------------------------
// Answers
// ---------------------------------------------------------------------------

export function applyAnswer(x: Drafted, questionId: string, optionId: string): void {
  const qq = x.draft.questions.find((q) => q.id === questionId);
  if (!qq) throw new Error(`No question ${questionId} in this draft`);
  if (!qq.options.some((o) => o.id === optionId)) throw new Error(`"${optionId}" is not an answer to "${qq.text}"`);
  const q = x.ctx.questions[questionId];
  if (q?.kind === "shared_wcs") applySharedWcs(x, qq, q, optionId);
  else if (q?.kind === "offset") applyOffset(x, q, optionId);
  else if (q?.kind === "adjust_amount") {
    if (optionId === "drop") x.draft.ops = x.draft.ops.filter((o) => o.op.id !== q.opId);
  }
  qq.answer = optionId;
  // The ops this question touches, as they are now.
  if (q?.kind === "offset") qq.opIds = x.draft.ops.filter((o) => o.op.id === q.baseId || o.op.id === q.adjustId).map((o) => o.op.id);
  if (q?.kind === "shared_wcs") qq.opIds = x.draft.ops.filter((o) => q.later.includes(o.op.setupId ?? "") && (o.op.kind === "cut" || o.op.kind === "probe" || o.op.kind === "adjust")).map((o) => o.op.id);
}

/** Answer every open question with its recommended option (save does this). Throws if one has none. */
export function answerRecommended(x: Drafted): string[] {
  const applied: string[] = [];
  for (const q of x.draft.questions) {
    if (q.answer !== undefined) continue;
    if (q.recommended === undefined) throw new Error(`Answer this first: ${q.text}`);
    applyAnswer(x, q.id, q.recommended);
    applied.push(`${q.text} → ${q.options.find((o) => o.id === q.recommended)?.label ?? q.recommended}`);
  }
  return applied;
}

// ---------------------------------------------------------------------------

export function clock(at: number): string {
  const d = new Date(at);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}
