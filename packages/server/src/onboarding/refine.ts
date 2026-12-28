/**
 * Optional copilot pass over a repo draft (M3 4): the model reads the scan, the README section and
 * the heuristic draft, and answers with an improved process as strict JSON. The answer is checked
 * against the process.yaml schema and validateProcess, and must only use files the scan found;
 * on any failure (or with no provider) the heuristic draft stands. Uses the copilot's provider
 * abstraction; no SDK of its own.
 */
import { z } from "zod";
import type { DraftOp, Op, SourceRef } from "@spindlemate/protocol";
import type { Provider } from "../copilot/provider.js";
import { processFromObject, processToYaml } from "../projects/process.js";
import YAML from "yaml";
import { addSharedWcsQuestions, dop, short, src, toProcess, type Drafted } from "./draftModel.js";
import type { PartScan } from "./scan.js";

const sourceSchema = z.object({
  kind: z.enum(["readme", "file", "header"]),
  path: z.string().min(1).max(512),
  line: z.number().int().min(1).optional(),
  text: z.string().max(400).optional(),
});

const answerSchema = z.object({
  process: z.object({ name: z.string().min(1) }).passthrough(),
  sources: z.record(z.string(), z.array(sourceSchema)).default({}),
  guesses: z.array(z.string()).default([]),
  notes: z.string().max(2000).optional(),
});

export interface RefineResult {
  x: Drafted;
  used: "copilot" | "heuristic";
  /** Why the heuristic draft was kept (undefined when the copilot's was used). */
  error: string | undefined;
  notes: string | undefined;
}

const SYSTEM = `You draft machining processes for the Makera Z1 CNC controller from a part's repo.
Reply with ONE JSON object and nothing else (no prose, no code fences):
{"process": <process.yaml as JSON>, "sources": {"<opId>": [{"kind":"readme"|"file"|"header","path":"…","line":12,"text":"…"}]}, "guesses": ["<opId>", …], "notes": "one or two sentences on what you weren't sure of"}
Rules:
- "process" uses the process.yaml schema of the draft you are given (same field names: id, name, setups[{id,name,wcs,fixture}], ops[{id,title,kind,setup,requires,…}]). Op kinds: cut (file), probe (plan or routine), manual (checklist), measure (features with name/nominal/tol), adjust (changes[{target,expr,label}]), check (question).
- Use only files listed in "files". Never invent G-code. Keep probe plans' G-code lines as given.
- Expressions refer to earlier ops' values as opId.name.
- Each later setup that shares a WCS slot must zero it (probe or adjust op) before its first cut.
- Cite README lines (path + line) or file headers for every op in "sources". List ops you guessed in "guesses".
- Improve on the heuristic draft where the README says more; don't drop steps the README asks for.`;

function extractJson(text: string): unknown {
  const t = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "");
  const a = t.indexOf("{");
  const b = t.lastIndexOf("}");
  if (a < 0 || b <= a) throw new Error("no JSON object in the reply");
  return JSON.parse(t.slice(a, b + 1));
}

export function refinePrompt(scan: PartScan, heuristic: Drafted): string {
  const proc = toProcess(heuristic.draft, heuristic.draft.partId);
  return JSON.stringify(
    {
      files: scan.files.map((f) => ({ path: f.path, kind: f.kind, tools: f.tools, wcs: f.wcs, estimatedSec: f.estimatedSec, stock: f.stock, notes: f.notes })),
      readme: scan.section ? { path: scan.section.path, heading: scan.section.heading, lines: scan.section.lines.map((l) => `${l.n}: ${l.text}`) } : undefined,
      heuristicDraft: YAML.parse(processToYaml(proc)) as unknown,
      heuristicSources: Object.fromEntries(heuristic.draft.ops.map((o) => [o.op.id, o.source.map((s) => ({ kind: s.kind, path: s.path, line: s.line }))])),
      openQuestions: heuristic.draft.questions.map((q) => q.text),
    },
    null,
    1,
  );
}

/** Ask the model for a better draft; fall back to the heuristic on any failure. */
export async function refineDraft(provider: Provider | undefined, scan: PartScan, heuristic: Drafted, opts: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<RefineResult> {
  const keep = (error: string): RefineResult => ({ x: heuristic, used: "heuristic", error, notes: undefined });
  if (!provider) return keep("no AI provider configured");
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), opts.timeoutMs ?? 90_000);
  opts.signal?.addEventListener("abort", () => ac.abort());
  let text: string;
  try {
    const r = await provider.turn({ system: SYSTEM, tools: [], history: provider.userMessage(refinePrompt(scan, heuristic), undefined), signal: ac.signal, onText: () => undefined });
    if (r.stop === "refusal") return keep(`the model declined: ${r.stopDetail ?? "refusal"}`);
    text = r.text;
  } catch (e) {
    return keep(`the model call failed: ${(e as Error).message}`);
  } finally {
    clearTimeout(timer);
  }
  let parsed: z.output<typeof answerSchema>;
  try {
    const a = answerSchema.safeParse(extractJson(text));
    if (!a.success) return keep(`the reply didn't match the draft format: ${a.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
    parsed = a.data;
  } catch (e) {
    return keep(`the reply wasn't JSON: ${(e as Error).message}`);
  }
  const partId = heuristic.draft.partId;
  let ops: Op[];
  let setups;
  try {
    const p = processFromObject(parsed.process, partId);
    ops = p.ops;
    setups = p.setups;
  } catch (e) {
    return keep(`the copilot's process didn't validate: ${(e as Error).message}`);
  }
  const known = new Set(scan.files.map((f) => f.path));
  const invented = ops.filter((o) => o.kind === "cut" && !known.has(o.file) && !heuristic.ctx.files[o.file]);
  if (invented.length) return keep(`the copilot used files that aren't in the repo: ${invented.map((o) => (o.kind === "cut" ? o.file : "")).join(", ")}`);
  const readmePath = scan.section?.path;
  const draftOps: DraftOp[] = ops.map((op) => {
    const refs: SourceRef[] = (parsed.sources[op.id] ?? [])
      .filter((s) => known.has(s.path) || s.path === readmePath)
      .map((s) => ({ kind: s.kind, path: s.path, line: s.line, at: undefined, text: s.text === undefined ? undefined : short(s.text) }));
    return dop(op, [...refs, src.copilot("Copilot reading of the README and files")], parsed.guesses.includes(op.id));
  });
  const lines = scan.section ? scan.section.lines.map((l) => ({ ...l, used: draftOps.some((o) => o.source.some((s) => s.kind === "readme" && s.path === readmePath && s.line === l.n)) })) : undefined;
  const found = heuristic.draft.found && lines && heuristic.draft.found.readme ? { ...heuristic.draft.found, readme: { ...heuristic.draft.found.readme, lines } } : heuristic.draft.found;
  const x: Drafted = {
    draft: { ...heuristic.draft, setups, ops: draftOps, questions: [], found },
    ctx: { files: { ...heuristic.ctx.files }, questions: {}, drafter: "copilot" },
  };
  addSharedWcsQuestions(x);
  return { x, used: "copilot", error: undefined, notes: parsed.notes };
}
