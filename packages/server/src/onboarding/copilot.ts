/**
 * The copilot and the open draft (M3/M4: "the copilot explains its reading and takes edits in
 * plain words"): `draft_get`, `draft_update`, `draft_answer`, and the open-draft block in the turn
 * context.
 *
 * - The open draft is the one a client's sheet shows (`draftShown`); tools default to it.
 * - `draft_update` takes a patch (name, step fields, added / removed / reordered steps, setups, the
 *   session span) or a whole draft. Either way it goes through DraftService.update, the same check
 *   as the client's `draftUpdate`, and a change that adds a validation problem is refused.
 * - The updated draft is broadcast as `draft`, so the open sheet shows the change at once.
 * - None of these move the machine, so they don't need the AI lock.
 */
import { z } from "zod";
import type { DraftOp, Op, ProcessDraft, Setup, SourceRef, WcsSlot } from "@mc/protocol";
import type { CopilotAgentHooks, CopilotTool } from "../copilot/copilot.js";
import type { ToolOutcome } from "../copilot/tools.js";
import { clock, draftIssues } from "./draftModel.js";
import type { DraftService } from "./service.js";

/** What the draft tools need from the onboarding plugin. */
export interface DraftDesk {
  drafts: DraftService;
  /** Id of the draft a client's sheet shows, if any. */
  shown(): string | undefined;
  /** Send a changed draft to the clients. */
  publish(d: ProcessDraft): void;
}

const WCS = ["G54", "G55", "G56", "G57", "G58", "G59"] as const satisfies readonly WcsSlot[];

function cite(s: SourceRef): string {
  switch (s.kind) {
    case "readme":
      return `${s.path ?? "README"}${s.line !== undefined ? `:${s.line}` : ""}`;
    case "file":
    case "header":
      return `${s.path ?? "file"}${s.kind === "header" ? " header" : ""}`;
    case "session":
      return s.at !== undefined ? `session ${clock(s.at)}` : "session";
    case "copilot":
      return "copilot";
    case "user":
      return "Will";
  }
}

/** Drop undefined fields and empty arrays, so the model reads less. */
function lean<T>(v: T): T {
  return JSON.parse(JSON.stringify(v, (_k, x: unknown) => (Array.isArray(x) && x.length === 0 ? undefined : x))) as T;
}

function where(d: ProcessDraft): string {
  if (d.origin.kind === "repo") return `steps for the Part ${d.origin.partId}, drafted from its files`;
  if (d.origin.kind === "session") return `a new Part from the session, ${clock(d.origin.from)} to ${clock(d.origin.to)}`;
  return "a new Part";
}

/** The draft as draft_get returns it: every step in full (to patch), the rest short. */
export function draftView(d: ProcessDraft) {
  const sel = d.selection;
  const inSpan = d.timeline && sel ? d.timeline.filter((i) => i.at >= sel.from && i.at <= sel.to) : undefined;
  const head = lean({
    id: d.id,
    name: d.name,
    what: where(d),
    savesInto: d.partId ?? "a new Part named after the draft",
    setups: d.setups.map((s) => ({ id: s.id, name: s.name, wcs: s.wcs })),
  });
  // ops stay whole (empty lists included) so a patch can name any field
  const steps = d.ops.map((o, i) => ({ n: i + 1, guess: o.guess || undefined, from: o.source.map(cite).join(", ") || undefined, op: o.op }));
  const rest = lean({
    questions: d.questions.map((q) => ({
      id: q.id,
      text: q.text,
      detail: q.detail,
      steps: q.opIds,
      options: q.options.map((o) => ({ id: o.id, label: o.label, detail: o.detail })),
      recommended: q.recommended,
      answer: q.answer,
    })),
    leftOut: d.leftOut,
    found: d.found
      ? {
          files: d.found.files.map((f) => ({ path: f.path, kind: f.kind, tools: f.tools, wcs: f.wcs, notes: f.notes })),
          readme: d.found.readme ? { path: d.found.readme.path, heading: d.found.readme.heading, used: d.found.readme.lines.filter((l) => l.used).map((l) => `${l.n}: ${l.text}`) } : undefined,
        }
      : undefined,
    session: sel
      ? {
          selection: { from: sel.from, to: sel.to, fromClock: clock(sel.from), toClock: clock(sel.to) },
          selected: inSpan?.map((i) => `${clock(i.at)} ${i.text}${i.detail ? ` (${i.detail})` : ""}${i.minor ? " [minor]" : ""}${i.flagged ? " [flagged]" : ""}`),
          rows: d.timeline?.length,
        }
      : undefined,
    wouldStopSaving: draftIssues(d),
  });
  return { ...head, steps, ...rest };
}

/** The open-draft block for the copilot's turn context; undefined when no sheet is open. */
export function openDraftContext(desk: DraftDesk): string | undefined {
  const id = desk.shown();
  const d = id ? desk.drafts.get(id) : undefined;
  if (!d) return undefined;
  const open = d.questions.filter((q) => q.answer === undefined);
  const guesses = d.ops.flatMap((o, i) => (o.guess ? [`${i + 1} "${o.op.title}"`] : []));
  const lines = [
    `Will has the draft sheet open: "${d.name}" (id ${d.id}), ${where(d)}. ${d.ops.length} steps in ${d.setups.length} setup${d.setups.length === 1 ? "" : "s"}. Nothing is saved until Will presses Save Part.`,
    open.length ? `Open questions: ${open.map((q) => `${q.id} "${q.text}"`).join("; ")}.` : "No open questions.",
    guesses.length ? `Steps the drafter guessed: ${guesses.join(", ")}.` : undefined,
    d.leftOut.length ? `Left out: ${d.leftOut.join(", ")}.` : undefined,
    "Read it with draft_get, change it with draft_update (or answer a question with draft_answer) when Will asks for a change in plain words. They change the draft; once it is saved as a Part, change the saved steps with process_get / process_update. None of these move the machine.",
  ];
  return `<open_draft>\n${lines.filter(Boolean).join("\n")}\n</open_draft>`;
}

/** Part / controller agent hooks plus the open draft in each turn's context. */
export function withDraftContext(hooks: CopilotAgentHooks | undefined, desk: DraftDesk): CopilotAgentHooks {
  return {
    current: () => hooks?.current(),
    created: (id) => hooks?.created(id),
    system: (id) => hooks?.system(id),
    async context(id) {
      const base = await hooks?.context(id);
      const draft = openDraftContext(desk);
      return [base, draft].filter(Boolean).join("\n") || undefined;
    },
    beforePropose: (id) => hooks?.beforePropose(id),
  };
}

const stepPatch = z.object({
  id: z.string().describe("The step's op id (from draft_get)"),
  set: z
    .record(z.string(), z.unknown())
    .optional()
    .describe("Op fields to replace, e.g. {title}, {notes}, {checklist}, {passIf: [{label, expr}]}, {changes: [{target, expr, label}]}, {features}, {setupId}. id and kind can't change."),
  guess: z.boolean().optional().describe("false once Will confirms a guessed step"),
  remove: z.boolean().optional().describe("Delete the step"),
});

const updateSchema = z.object({
  draftId: z.string().optional().describe("Default: the draft open on Will's screen"),
  name: z.string().trim().min(1).max(120).optional().describe("The Part's name"),
  steps: z.array(stepPatch).max(60).optional(),
  add: z
    .array(
      z.object({
        after: z.string().optional().describe("Op id the new step goes after; omit to put it first"),
        op: z.record(z.string(), z.unknown()).describe("A whole op: id (new, unique), label, kind, title, setupId, requires, passIf, notes, and the kind's own fields"),
      }),
    )
    .max(20)
    .optional(),
  order: z.array(z.string()).optional().describe("Every step id, in the new order"),
  setups: z
    .array(z.object({ id: z.string(), name: z.string().trim().min(1).optional(), wcs: z.enum(WCS).optional() }))
    .optional()
    .describe("Rename a setup or change its WCS slot, by id"),
  selection: z.object({ from: z.number(), to: z.number() }).optional().describe("Session drafts: the span to draft, epoch ms (re-drafts the steps; earlier edits are replaced)"),
  draft: z.record(z.string(), z.unknown()).optional().describe("A whole ProcessDraft instead of the patch fields above"),
});

type UpdateInput = z.output<typeof updateSchema>;

function copilotSource(): SourceRef {
  return { kind: "copilot", path: undefined, line: undefined, at: Date.now(), text: undefined };
}

/** Apply the patch fields to a copy of the draft. Throws plain-words errors. */
export function patchDraft(d: ProcessDraft, p: UpdateInput): ProcessDraft {
  let ops: DraftOp[] = d.ops.map((o) => ({ ...o }));
  const byId = (id: string) => {
    const i = ops.findIndex((o) => o.op.id === id);
    if (i < 0) throw new Error(`There is no step ${id} in the draft. Step ids: ${ops.map((o) => o.op.id).join(", ")}.`);
    return i;
  };
  for (const s of p.steps ?? []) {
    const i = byId(s.id);
    const cur = ops[i]!;
    if (s.remove) {
      ops = ops.filter((_, k) => k !== i);
      continue;
    }
    let op = cur.op;
    if (s.set) {
      if ("id" in s.set && s.set["id"] !== op.id) throw new Error(`A step's id can't change (${op.id}). Remove it and add a new one instead.`);
      if ("kind" in s.set && s.set["kind"] !== op.kind) throw new Error(`A step's kind can't change (${op.id} is ${op.kind}). Remove it and add a new one instead.`);
      op = { ...op, ...s.set } as Op;
    }
    ops[i] = { op, guess: s.guess ?? cur.guess, source: s.set ? [...cur.source.filter((x) => x.kind !== "copilot"), copilotSource()] : cur.source };
  }
  for (const a of p.add ?? []) {
    const op = a.op as unknown as Op;
    if (typeof op.id !== "string" || !op.id) throw new Error("A new step needs an id.");
    if (ops.some((o) => o.op.id === op.id)) throw new Error(`There is already a step ${op.id}; pick a new id.`);
    const at = a.after === undefined ? 0 : byId(a.after) + 1;
    ops.splice(at, 0, { op, guess: false, source: [copilotSource()] });
  }
  if (p.order) {
    const ids = ops.map((o) => o.op.id);
    if (p.order.length !== ids.length || ids.some((id) => !p.order!.includes(id))) throw new Error(`order must list every step id once: ${ids.join(", ")}.`);
    ops = p.order.map((id) => ops[byId(id)]!);
  }
  let setups: Setup[] = d.setups;
  if (p.setups) {
    setups = d.setups.map((s) => {
      const c = p.setups!.find((x) => x.id === s.id);
      return c ? { ...s, ...(c.name !== undefined ? { name: c.name } : {}), ...(c.wcs !== undefined ? { wcs: c.wcs } : {}) } : s;
    });
    for (const c of p.setups) if (!d.setups.some((s) => s.id === c.id)) throw new Error(`There is no setup ${c.id}. Setups: ${d.setups.map((s) => s.id).join(", ")}.`);
  }
  if (p.selection && d.origin.kind !== "session") throw new Error("Only a session draft has a span to change.");
  return { ...d, name: p.name ?? d.name, ops, setups, ...(p.selection ? { selection: p.selection } : {}) };
}

function fail(e: unknown): ToolOutcome {
  return { ok: false, error: e instanceof Error ? e.message : String(e) };
}

function parse<S extends z.ZodType>(schema: S, input: unknown): z.output<S> {
  const p = schema.safeParse(input ?? {});
  if (!p.success) throw new Error(`Invalid input: ${z.prettifyError(p.error)}`);
  return p.data;
}

/** The draft a tool means: the given id, else the one on screen. */
function pick(desk: DraftDesk, draftId: string | undefined): ProcessDraft {
  const id = draftId ?? desk.shown();
  if (!id) throw new Error("No draft is open. Ask Will to open one: \"Make a Part from today\" or \"Draft steps from this Part's files\".");
  const d = desk.drafts.get(id);
  if (!d) throw new Error(`The draft ${id} is gone (saved, discarded, or the server restarted).`);
  return d;
}

export function copilotDraftTools(desk: DraftDesk): CopilotTool[] {
  const tool = <S extends z.ZodType>(name: string, description: string, schema: S, fn: (input: z.output<S>) => unknown): CopilotTool => ({
    name,
    description,
    schema,
    call: async (input) => {
      try {
        return { ok: true, result: fn(parse(schema, input)) };
      } catch (e) {
        return fail(e);
      }
    },
  });
  return [
    tool(
      "draft_get",
      "The draft Will is reviewing (a Part's steps not saved yet): its setups, every step in full with where it came from, the open questions, what was left out, what the scan found or the session span, and anything that would stop it saving. Defaults to the draft open on screen.",
      z.object({ draftId: z.string().optional() }),
      (i) => draftView(pick(desk, i.draftId)),
    ),
    tool(
      "draft_update",
      "Change the draft Will is reviewing when asked in plain words: rename the Part or a step, change a step's fields (checklist, gates, adjust expressions, measurements), add, remove or reorder steps, rename setups or change their WCS, or (session drafts) change the span. Send a patch, or a whole draft. Nothing is saved until Will presses Save Part, and nothing moves the machine.",
      updateSchema,
      (i) => {
        const cur = pick(desk, i.draftId);
        const next = i.draft ? ({ ...(i.draft as unknown as ProcessDraft), id: cur.id } as ProcessDraft) : patchDraft(cur, i);
        if (i.draft && !(typeof next.name === "string" && Array.isArray(next.setups) && Array.isArray(next.ops) && Array.isArray(next.questions) && Array.isArray(next.leftOut))) {
          throw new Error("Not changed: that isn't a whole draft. Send name, setups, ops, questions and leftOut as a draft has them, or use the patch fields.");
        }
        const before = new Set(draftIssues(cur));
        const added = draftIssues(next).filter((x) => !before.has(x));
        if (added.length && !i.selection) throw new Error(`Not changed: that would stop the draft saving. ${added.join(" ")}`);
        const saved = desk.drafts.update(next);
        desk.publish(saved);
        return { changed: true, draft: draftView(saved) };
      },
    ),
    tool(
      "draft_answer",
      "Answer one of the draft's questions for Will (only when Will has told you the answer). Some answers add or change steps.",
      z.object({ draftId: z.string().optional(), questionId: z.string(), optionId: z.string() }),
      (i) => {
        const cur = pick(desk, i.draftId);
        const d = desk.drafts.answer(cur.id, i.questionId, i.optionId);
        desk.publish(d);
        return { answered: true, draft: draftView(d) };
      },
    ),
  ];
}
