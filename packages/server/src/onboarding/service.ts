/**
 * Draft service: drafts live in memory by id; save writes them into a Part.
 *
 * - draftFromPart: scan the Part's working copy, heuristic draft, then (with an AI provider) a
 *   copilot refinement that replaces the draft if the person hasn't changed it meanwhile.
 * - draftFromSession: the journal's timeline, the default span unless one is given.
 * - save, repo origin: process.yaml (and PART.md if the repo has none, and any controller copies
 *   of files a WCS answer made) committed on the Part's controller branch.
 * - save, session origin: a new Part named after the draft, the library files used copied into
 *   gcode/, process.yaml and a short PART.md, committed.
 * Unanswered questions get their recommended answer at save. Errors are plain sentences.
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import type { DraftErrorReason, LibraryFile, Process, ProcessDraft } from "@spindlemate/protocol";
import type { Provider } from "../copilot/provider.js";
import type { PartStore } from "../projects/parts.js";
import { parseProcessYaml, ProcessError, processToYaml, routineIssues, validateProcess } from "../projects/process.js";
import type { EventRow, Store } from "../store.js";
import { answerRecommended, applyAnswer, clock, labelDraft, syncDerived, toProcess, type Drafted } from "./draftModel.js";
import { rewriteWcs } from "./gcodeText.js";
import { refineDraft } from "./refine.js";
import { draftFromScan } from "./repoDraft.js";
import { scanPart, type PartScan } from "./scan.js";
import { draftFromSession } from "./sessionDraft.js";
import { defaultSpan, sessionTimeline, type LibraryLookup, type TimelineEntry } from "./timeline.js";

export class DraftError extends Error {
  constructor(
    message: string,
    readonly draftId: string | undefined,
    /** Lets the client show a state instead of an error (e.g. "run a file first"). */
    readonly reason: DraftErrorReason | undefined = undefined,
  ) {
    super(message);
    this.name = "DraftError";
  }
}

export interface DraftLibrary {
  list(): LibraryFile[];
  get(id: string): LibraryFile | undefined;
  bytes(id: string): Uint8Array;
}

export interface DraftServiceDeps {
  parts: PartStore;
  /** Registered process versions (the saved draft's version is read back from here). */
  processes: { forPart(partId: string): Process[] };
  library: DraftLibrary;
  store: Store;
  /** The AI provider, or undefined when none is configured (the heuristic draft is used). */
  provider?: () => Provider | undefined;
  /** Open a Part in the UI (after saving a session draft into a new Part). */
  openPart?: (partId: string) => void;
  log?: (source: string, type: string, payload: unknown) => void;
  now?: () => number;
  refineTimeoutMs?: number;
}

interface Held extends Drafted {
  /** Bumped by every change the person makes, so a late copilot answer doesn't overwrite them. */
  rev: number;
  scan: PartScan | undefined;
  entries: TimelineEntry[] | undefined;
  refining: Promise<ProcessDraft | undefined> | undefined;
  /** When it was last saved to the database (drafts survive a restart). */
  savedAt: number | undefined;
}

const DAY = 24 * 3600_000;
const MAX_EVENTS = 50_000;

const updateSchema = z.object({
  id: z.string(),
  name: z.string().trim().min(1, "Give the part a name").max(120),
  setups: z.array(z.object({ id: z.string(), name: z.string(), wcs: z.string() }).passthrough()),
  ops: z.array(z.object({ op: z.object({ id: z.string(), kind: z.string(), title: z.string() }).passthrough(), source: z.array(z.unknown()), guess: z.boolean() })),
  selection: z.object({ from: z.number(), to: z.number() }).optional(),
});

/** Plain-words version of a process validation error. */
export function plainIssues(e: unknown): string {
  if (e instanceof ProcessError && e.issues.length) return e.issues.map((i) => i.replace(/^setups: /, "")).join(" ");
  return (e as Error).message;
}

export function journalEvents(store: Store, from: number, to: number): EventRow[] {
  const rows = store.db.prepare("SELECT * FROM events WHERE ts >= ? AND ts <= ? ORDER BY id LIMIT ?").all(from, to, MAX_EVENTS) as { id: number; ts: number; source: string; type: string; payload: string }[];
  return rows.map((r) => {
    let payload: unknown;
    try {
      payload = JSON.parse(r.payload);
    } catch {
      payload = undefined;
    }
    return { ...r, payload };
  });
}

/** Library lookup by name: the newest file of that name added before the play (else any). */
export function libraryLookup(library: DraftLibrary): LibraryLookup {
  return (name, at) => {
    const same = library.list().filter((f) => f.name === name);
    const f = same.filter((x) => x.addedAt <= at + 60_000).sort((a, b) => b.addedAt - a.addedAt)[0] ?? same.sort((a, b) => b.addedAt - a.addedAt)[0];
    return f ? { id: f.id, md5: f.md5, name: f.name, estimatedSec: f.stats?.estimatedSec, tools: f.stats?.tools ?? [], wcs: f.stats?.wcs ?? [] } : undefined;
  };
}

const DRAFT_KEY = "draft:";
const DRAFT_KEEP_MS = 30 * 24 * 3600_000;

export class DraftService {
  private drafts = new Map<string, Held>();
  private now: () => number;

  constructor(private d: DraftServiceDeps) {
    this.now = d.now ?? Date.now;
    // Drafts being reviewed survive a restart; ones left untouched for a month are dropped.
    for (const [key, h] of d.store.statesWithPrefix<Held>(DRAFT_KEY)) {
      if (this.now() - (h.savedAt ?? h.draft.createdAt) > DRAFT_KEEP_MS) d.store.setState(key, undefined);
      else {
        labelDraft(h.draft);
        this.drafts.set(h.draft.id, { ...h, refining: undefined });
      }
    }
  }

  /** Save a draft's state after a change, so a restart doesn't lose it. */
  private keep(h: Held): void {
    labelDraft(h.draft);
    h.savedAt = this.now();
    this.d.store.setState(`${DRAFT_KEY}${h.draft.id}`, { ...h, refining: undefined });
  }

  private drop(id: string): void {
    this.drafts.delete(id);
    this.d.store.setState(`${DRAFT_KEY}${id}`, undefined);
  }

  get(id: string): ProcessDraft | undefined {
    return this.drafts.get(id)?.draft;
  }

  /** Internal state (tests, the copilot pass). */
  held(id: string): Drafted | undefined {
    return this.drafts.get(id);
  }

  private must(id: string): Held {
    const h = this.drafts.get(id);
    if (!h) throw new DraftError("That draft is gone (it was saved or discarded). Start it again.", id);
    return h;
  }

  /** Scan the Part and draft its process (the heuristic draft; call refine() for the copilot pass). */
  fromPart(partId: string): ProcessDraft {
    if (!this.d.parts.exists(partId)) throw new DraftError(`There is no part ${partId}.`, undefined);
    const scan = scanPart(this.d.parts.path(partId));
    const x = draftFromScan(scan, partId, this.d.parts.manifest(partId).name);
    const h: Held = { ...x, rev: 0, scan, entries: undefined, refining: undefined, savedAt: undefined };
    this.drafts.set(x.draft.id, h);
    this.keep(h);
    this.d.log?.("server", "draft.created", { id: x.draft.id, origin: "repo", partId, ops: x.draft.ops.length, drafter: "heuristic" });
    return x.draft;
  }

  /**
   * The copilot pass. Resolves the improved draft, or undefined when the heuristic one stands
   * (no provider, a bad answer, or the person changed the draft meanwhile).
   */
  refine(id: string): Promise<ProcessDraft | undefined> {
    const h = this.must(id);
    if (h.refining) return h.refining;
    const provider = this.d.provider?.();
    if (!provider || !h.scan) return Promise.resolve(undefined);
    const rev = h.rev;
    const run = (async () => {
      const r = await refineDraft(provider, h.scan!, { draft: h.draft, ctx: h.ctx }, { timeoutMs: this.d.refineTimeoutMs ?? 90_000 });
      this.d.log?.("server", "draft.refined", { id, drafter: r.used, error: r.error });
      const now = this.drafts.get(id);
      if (r.used !== "copilot" || !now || now.rev !== rev) return undefined;
      now.draft = r.x.draft;
      now.ctx = r.x.ctx;
      this.keep(now);
      return now.draft;
    })();
    h.refining = run.finally(() => {
      const now = this.drafts.get(id);
      if (now) now.refining = undefined;
    });
    return h.refining;
  }

  /** Which drafter made the current draft. */
  drafter(id: string): "heuristic" | "copilot" | undefined {
    return this.drafts.get(id)?.ctx.drafter;
  }

  fromSession(from: number | undefined, to: number | undefined): ProcessDraft {
    const end = to ?? this.now();
    const start = Math.min(from ?? end, end) - DAY;
    const entries = sessionTimeline(journalEvents(this.d.store, start, end + 60_000), { library: libraryLookup(this.d.library) });
    const span = from !== undefined || to !== undefined ? { from: from ?? entries[0]?.at ?? start, to: end } : defaultSpan(entries);
    if (!span || !entries.some((e) => e.at >= span.from && e.at <= span.to && !e.minor)) throw new DraftError("Nothing in the journal for that span: no files, probes or offsets to make steps from.", undefined, "empty_session");
    const x = draftFromSession(entries, span);
    const h: Held = { ...x, rev: 0, scan: undefined, entries, refining: undefined, savedAt: undefined };
    this.drafts.set(x.draft.id, h);
    this.keep(h);
    this.d.log?.("server", "draft.created", { id: x.draft.id, origin: "session", from: span.from, to: span.to, ops: x.draft.ops.length, drafter: "heuristic" });
    return x.draft;
  }

  /** Replace the server's copy after client edits; a new selection re-drafts the session span. */
  update(incoming: ProcessDraft): ProcessDraft {
    const h = this.must(incoming.id);
    const p = updateSchema.safeParse(incoming);
    if (!p.success) throw new DraftError(`That draft change isn't valid: ${p.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`, incoming.id);
    h.rev++;
    const sel = incoming.selection;
    const old = h.draft.selection;
    if (h.draft.origin.kind === "session" && h.entries && sel && (!old || sel.from !== old.from || sel.to !== old.to)) {
      const x = draftFromSession(h.entries, sel, { name: incoming.name });
      h.draft = { ...x.draft, id: h.draft.id, createdAt: h.draft.createdAt };
      h.ctx = x.ctx;
      this.keep(h);
      return h.draft;
    }
    h.draft = {
      ...h.draft,
      name: incoming.name.trim(),
      setups: incoming.setups,
      ops: incoming.ops,
      // Answers go through draftAnswer; keep the server's questions but follow op renames/removals.
      questions: h.draft.questions.map((q) => ({ ...q, opIds: q.opIds.filter((id) => incoming.ops.some((o) => o.op.id === id)) })),
    };
    syncDerived(h);
    this.keep(h);
    return h.draft;
  }

  answer(draftId: string, questionId: string, optionId: string): ProcessDraft {
    const h = this.must(draftId);
    h.rev++;
    try {
      applyAnswer(h, questionId, optionId);
    } catch (e) {
      throw new DraftError((e as Error).message, draftId);
    }
    syncDerived(h);
    this.keep(h);
    return h.draft;
  }

  discard(draftId: string): void {
    this.drop(draftId);
  }

  /** Write the draft into a Part and commit. Resolves the Part id. */
  async save(draftId: string): Promise<{ partId: string; process: Process }> {
    const h = this.must(draftId);
    let applied: string[];
    try {
      applied = answerRecommended(h);
    } catch (e) {
      throw new DraftError((e as Error).message, draftId);
    }
    const problems = syncDerived(h);
    if (problems.length) throw new DraftError(problems.join(" "), draftId);
    const d = h.draft;
    if (!d.ops.length) throw new DraftError("The draft has no steps to save.", draftId);
    const proc = toProcess(d, d.origin.kind === "repo" ? d.origin.partId : undefined);
    try {
      const routines = routineIssues(proc);
      if (routines.length) throw ProcessError.of(routines);
      validateProcess(proc);
      parseProcessYaml(processToYaml(proc), proc.partId);
    } catch (e) {
      throw new DraftError(plainIssues(e), draftId);
    }
    const res = d.origin.kind === "repo" ? await this.saveRepo(h, proc, d.origin.partId) : await this.saveSession(h, proc);
    this.d.log?.("ui", "draft.saved", { id: draftId, partId: res.partId, origin: d.origin.kind, version: res.process.version, drafter: h.ctx.drafter, recommendedApplied: applied });
    this.drop(draftId);
    return res;
  }

  private fileBytes(h: Held, partId: string | undefined, path: string): Uint8Array {
    const src = h.ctx.files[path];
    if (src?.kind === "library") {
      const f = this.d.library.get(src.libraryId);
      if (!f) throw new DraftError(`${src.name} isn't in the file library any more, so it can't be copied into the part.`, h.draft.id);
      const bytes = this.d.library.bytes(src.libraryId);
      if (createHash("md5").update(bytes).digest("hex") !== src.md5) throw new DraftError(`${src.name} in the file library changed since the session; re-run the draft.`, h.draft.id);
      return src.rewrite ? new TextEncoder().encode(rewriteWcs(new TextDecoder().decode(bytes), src.rewrite.from, src.rewrite.to)) : bytes;
    }
    if (src?.kind === "repo") {
      if (!partId) throw new DraftError(`No part to read ${src.path} from.`, h.draft.id);
      const text = this.readRepo(h, partId, src.path).toString("utf8");
      return new TextEncoder().encode(rewriteWcs(text, src.rewrite.from, src.rewrite.to));
    }
    throw new DraftError(`${path} isn't a file from the session or the library, so there is nothing to copy into the part.`, h.draft.id);
  }

  private readRepo(h: Held, partId: string, path: string): Buffer {
    try {
      return this.d.parts.readWorking(partId, path);
    } catch {
      throw new DraftError(`${path} isn't in the part's repo.`, h.draft.id);
    }
  }

  private async saveRepo(h: Held, proc: Process, partId: string): Promise<{ partId: string; process: Process }> {
    const parts = this.d.parts;
    if (!parts.exists(partId)) throw new DraftError(`There is no part ${partId} any more.`, h.draft.id);
    const files: Record<string, string | Uint8Array> = {};
    for (const op of proc.ops) {
      if (op.kind !== "cut") continue;
      if (h.ctx.files[op.file]) files[op.file] = this.fileBytes(h, partId, op.file);
      else this.readRepo(h, partId, op.file);
    }
    const manifest = parts.manifest(partId);
    files[manifest.process ?? "process.yaml"] = processToYaml(proc);
    const brief = manifest.brief ?? "PART.md";
    let hasBrief = true;
    try {
      parts.readWorking(partId, brief);
    } catch {
      hasBrief = false;
    }
    if (!hasBrief) files[brief] = repoBrief(h.draft, this.now());
    await parts.commitFiles(partId, files, `process: drafted from the repo (${proc.ops.length} steps in ${proc.setups.length} setup${proc.setups.length === 1 ? "" : "s"})`);
    return { partId, process: this.registered(h, partId) };
  }

  private async saveSession(h: Held, proc: Process): Promise<{ partId: string; process: Process }> {
    const parts = this.d.parts;
    // Resolve every file first, so nothing is created when one is missing.
    const copies: Record<string, Uint8Array> = {};
    for (const op of proc.ops) if (op.kind === "cut") copies[op.file] = this.fileBytes(h, undefined, op.file);
    const created = await parts.create(h.draft.name);
    const partId = created.id;
    const p: Process = { ...proc, id: `${partId}:main`, partId };
    const files: Record<string, string | Uint8Array> = { ...copies };
    files[created.manifest.process ?? "process.yaml"] = processToYaml(p);
    files[created.manifest.brief ?? "PART.md"] = sessionBrief(h.draft, this.now());
    await parts.commitFiles(partId, files, `process: drafted from the session on ${day(h.draft.origin.kind === "session" ? h.draft.origin.from : this.now())}`);
    const saved = this.registered(h, partId);
    this.d.openPart?.(partId);
    return { partId, process: saved };
  }

  private registered(h: Held, partId: string): Process {
    const err = this.d.parts.processError(partId);
    if (err) throw new DraftError(`Saved, but the part's process didn't load: ${err}`, h.draft.id);
    const p = this.d.processes.forPart(partId).find((x) => x.id === `${partId}:main`) ?? this.d.processes.forPart(partId)[0];
    if (!p) throw new DraftError("Saved, but the part's process didn't load.", h.draft.id);
    return p;
  }
}

function day(at: number): string {
  return new Date(at).toLocaleDateString("en-CA");
}

function stepList(d: ProcessDraft): string {
  return d.ops.map((o, i) => `${i + 1}. ${o.op.title} (${o.op.kind}${o.guess ? ", my guess" : ""})`).join("\n");
}

function sessionBrief(d: ProcessDraft, now: number): string {
  const o = d.origin.kind === "session" ? d.origin : undefined;
  const when = o ? `${day(o.from)}, ${clock(o.from)}–${clock(o.to)}` : day(now);
  return `# ${d.name}

Made by the controller from your session on ${when}: ${d.ops.length} steps in ${d.setups.length} setup${d.setups.length === 1 ? "" : "s"}. Edit anything; the steps live in \`process.yaml\`.

## What it is
(Say what the part is for and what it mates with.)

## Steps
${stepList(d)}
${d.leftOut.length ? `\n## Left out of the steps\n${d.leftOut.map((l) => `- ${l}`).join("\n")}\n` : ""}`;
}

function repoBrief(d: ProcessDraft, now: number): string {
  const readme = d.found?.readme;
  return `# ${d.name}

Steps drafted by the controller on ${day(now)} from ${readme ? `${readme.path}${readme.heading ? ` ("${readme.heading}")` : ""} and ` : ""}the G-code files. The steps live in \`process.yaml\`.

## Steps
${stepList(d)}
`;
}
