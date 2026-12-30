/**
 * Draft review model (M3/M4): pure edits on a ProcessDraft, the source cites, and spotting the
 * draft that answers a request. No React; unit-tested.
 */
import { withStepLabels, type DraftOp, type ExpectedFeature, type Op, type Process, type ProcessDraft, type SourceRef } from "@spindlemate/protocol";
import { groupSteps, moveOp, type StepGroup } from "./stepModel.ts";

function basename(path: string): string {
  return path.split("/").pop() ?? path;
}

/** "10:05" (24-hour, like the journal). */
export function clock(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/** Short cite for a source: `README:12`, `probe-corner.nc`, `op1.nc header`, `10:05`, `copilot`, `you`. */
export function sourceCite(s: SourceRef): { text: string; title: string } {
  const quote = s.text ? `: "${s.text}"` : "";
  switch (s.kind) {
    case "readme": {
      const name = s.path ? basename(s.path).replace(/\.(md|markdown|txt)$/i, "") : "README";
      return { text: s.line !== undefined ? `${name}:${s.line}` : name, title: `${s.path ?? name}${s.line !== undefined ? ` line ${s.line}` : ""}${quote}` };
    }
    case "file":
      return { text: s.path ? `${basename(s.path)}${s.line !== undefined ? `:${s.line}` : ""}` : "file", title: `${s.path ?? "a file"}${quote}` };
    case "header":
      return { text: s.path ? `${basename(s.path)} header` : "file header", title: `G-code header of ${s.path ?? "a file"}${quote}` };
    case "session":
      return { text: s.at !== undefined ? clock(s.at) : "session", title: `From your session${s.at !== undefined ? ` at ${clock(s.at)}` : ""}${quote}` };
    case "copilot":
      return { text: "copilot", title: `The copilot's suggestion${quote}` };
    case "user":
      return { text: "you", title: `You added this${quote}` };
  }
}

/** The draft's steps as setup cards, like the step editor. */
export function draftGroups(d: ProcessDraft): StepGroup[] {
  return groupSteps(asProcess(d));
}

function asProcess(d: ProcessDraft): Process {
  return withStepLabels({ id: d.id, partId: d.partId, name: d.name, version: 0, setups: d.setups, ops: d.ops.map((x) => x.op) });
}

function withOps(d: ProcessDraft, ops: DraftOp[]): ProcessDraft {
  return { ...d, ops };
}

/** Rename a step. A renamed guess isn't a guess any more. */
export function renameDraftOp(d: ProcessDraft, index: number, title: string): ProcessDraft {
  const cur = d.ops[index];
  const t = title.trim();
  if (!cur || t === "" || (t === cur.op.title && !cur.guess)) return d;
  return withOps(
    d,
    d.ops.map((x, i) => (i === index ? { ...x, op: { ...x.op, title: t }, guess: false } : x)),
  );
}

/** Move a step up or down (across a setup edge it joins the next setup, like the editor). */
export function moveDraftOp(d: ProcessDraft, index: number, dir: -1 | 1): ProcessDraft {
  const p = asProcess(d);
  const moved = moveOp(p, index, dir);
  if (moved === p) return d;
  // moveOp either swapped two neighbours or changed one step's setup
  const a = d.ops[index];
  const b = d.ops[index + dir];
  if (!a || !b) return d;
  const ops = [...d.ops];
  if (moved.ops[index]?.id === a.op.id) ops[index] = { ...a, op: moved.ops[index] ?? a.op };
  else {
    ops[index] = b;
    ops[index + dir] = a;
  }
  return withOps(d, ops);
}

/** Delete a step, and any question that only asked about it. */
export function deleteDraftOp(d: ProcessDraft, index: number): ProcessDraft {
  const cur = d.ops[index];
  if (!cur) return d;
  const id = cur.op.id;
  const questions = d.questions.filter((q) => !(q.opIds.length > 0 && q.opIds.every((o) => o === id))).map((q) => ({ ...q, opIds: q.opIds.filter((o) => o !== id) }));
  return { ...d, ops: d.ops.filter((_, i) => i !== index), questions };
}

/**
 * Blanks the drafter left for the person ("___" in where, an expected value of 0): the server
 * won't save until they're filled (onboarding draftModel syncDerived).
 */
export function featureBlanks(f: ExpectedFeature): { where: boolean; nominal: boolean } {
  return { where: f.where.includes("___") || f.where.trim() === "", nominal: f.nominal === 0 };
}

export function hasBlanks(op: Op): boolean {
  return op.kind === "measure" && op.features.some((f) => {
    const b = featureBlanks(f);
    return b.where || b.nominal;
  });
}

/** The drafter's hint inside a blank: "___ what you measured before…" → "what you measured before…". */
export function blankHint(where: string): string {
  return where.replace(/_{3,}\s*/g, "").trim();
}

/** Edit one measurement of a measure step (the server re-works the Z change that uses it). */
export function editDraftFeature(d: ProcessDraft, index: number, featureIndex: number, patch: Partial<ExpectedFeature>): ProcessDraft {
  const cur = d.ops[index];
  if (!cur || cur.op.kind !== "measure" || !cur.op.features[featureIndex]) return d;
  const op = cur.op;
  const features = op.features.map((f, i) => (i === featureIndex ? { ...f, ...patch } : f));
  if (JSON.stringify(features) === JSON.stringify(op.features)) return d;
  return withOps(
    d,
    d.ops.map((x, i) => (i === index ? { ...x, op: { ...op, features } } : x)),
  );
}

/** Record an answer locally (the server gets `draftAnswer` and may rework the steps). */
export function answerDraft(d: ProcessDraft, questionId: string, optionId: string): ProcessDraft {
  return { ...d, questions: d.questions.map((q) => (q.id === questionId ? { ...q, answer: optionId } : q)) };
}

/** Ops waiting on an unanswered question. */
export function pendingOps(d: ProcessDraft): Set<string> {
  return new Set(d.questions.filter((q) => q.answer === undefined).flatMap((q) => q.opIds));
}

/** The draft that came back for a request: the newest one whose id wasn't there before. */
export function newDraftId(before: ReadonlySet<string>, drafts: Readonly<Record<string, ProcessDraft>>): string | undefined {
  let best: ProcessDraft | undefined;
  for (const [id, d] of Object.entries(drafts)) {
    if (before.has(id)) continue;
    if (!best || d.createdAt > best.createdAt) best = d;
  }
  return best?.id;
}
