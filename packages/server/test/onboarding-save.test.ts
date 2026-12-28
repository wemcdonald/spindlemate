import { afterEach, describe, expect, it } from "vitest";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import YAML from "yaml";
import type { AdjustOp, CutOp, MeasureOp, ProcessDraft } from "@spindlemate/protocol";
import { analyzeGcode } from "../src/analyze.js";
import type { Provider, TurnRequest } from "../src/copilot/provider.js";
import { Library } from "../src/library.js";
import { git } from "../src/projects/git.js";
import { PartStore } from "../src/projects/parts.js";
import { parseProcessYaml, processToYaml, ProcessVersions } from "../src/projects/process.js";
import { Store } from "../src/store.js";
import { toProcess } from "../src/onboarding/draftModel.js";
import { refineDraft } from "../src/onboarding/refine.js";
import { draftFromScan } from "../src/onboarding/repoDraft.js";
import { scanPart } from "../src/onboarding/scan.js";
import { DraftService } from "../src/onboarding/service.js";
import { addM4Files, at, FIXTURES, m4Journal } from "./fixtures/m4-session.js";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c();
});

const tmp = (p: string) => {
  const d = mkdtempSync(join(tmpdir(), p));
  cleanups.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
};

/** A git repo with a fixture's files, imported as a Part. */
async function rig(fixture = "repo-bracket", opts: { provider?: () => Provider | undefined; now?: () => number } = {}) {
  const store = new Store(":memory:");
  cleanups.push(() => store.close());
  const processes = new ProcessVersions(store.db);
  const parts = new PartStore({ dir: tmp("mc-parts-"), processes });
  const library = new Library(store.db, tmp("mc-lib-"), analyzeGcode);
  const src = join(tmp("mc-src-"), fixture);
  cpSync(join(FIXTURES, fixture), src, { recursive: true });
  await git(src, ["init", "-q", "-b", "main"]);
  await git(src, ["add", "-A"]);
  await git(src, ["commit", "-q", "-m", "CAM output"]);
  const opened: string[] = [];
  const drafts = new DraftService({ parts, processes, library, store, log: (s, t, p) => store.log(s, t, p), openPart: (id) => opened.push(id), ...(opts.provider ? { provider: opts.provider } : {}), ...(opts.now ? { now: opts.now } : {}) });
  return { store, processes, parts, library, drafts, src, opened };
}

const log = async (cwd: string) => (await git(cwd, ["log", "--format=%s"])).trim().split("\n");

describe("draftSave, repo origin", () => {
  it("writes process.yaml (+ PART.md) on the controller branch; it parses, validates and registers", async () => {
    const r = await rig();
    const part = await r.parts.import(r.src, undefined);
    const d = r.drafts.fromPart(part.id);
    expect(d.origin).toEqual({ kind: "repo", partId: part.id });
    const saved = await r.drafts.save(d.id);
    expect(saved.partId).toBe(part.id);
    expect(saved.process).toMatchObject({ id: `${part.id}:main`, version: 1 });
    expect(saved.process.ops).toHaveLength(10);
    const cwd = r.parts.path(part.id);
    expect((await git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"])).trim()).toBe("controller");
    expect((await log(cwd))[0]).toBe("process: drafted from the repo (10 steps in 2 setups)");
    const yaml = readFileSync(join(cwd, "process.yaml"), "utf8");
    expect(parseProcessYaml(yaml, part.id).setups.map((s) => s.wcs)).toEqual(["G54", "G54"]);
    expect(readFileSync(join(cwd, "PART.md"), "utf8")).toMatch(/Steps drafted by the controller .* from README\.md \("Making one"\)/);
    expect(r.parts.processError(part.id)).toBeUndefined();
    expect(r.drafts.get(d.id)).toBeUndefined();
    // The recommended answer was applied to the open question.
    expect(r.store.page({ before: undefined, limit: 1, type: "draft.saved", source: undefined })[0]?.payload).toMatchObject({ recommendedApplied: [expect.stringMatching(/Yes, restore per setup$/)] });
  });

  it("a draft being reviewed survives a server restart, answers and edits included", async () => {
    const r = await rig();
    const part = await r.parts.import(r.src, undefined);
    const d = r.drafts.fromPart(part.id);
    r.drafts.answer(d.id, "q-wcs-g54", "own_wcs");
    const edited = r.drafts.update({ ...r.drafts.get(d.id)!, name: "Bracket, reviewed" });
    // Restart: a new service over the same database.
    const again = new DraftService({ parts: r.parts, processes: r.processes, library: r.library, store: r.store });
    expect(again.get(d.id)).toEqual(edited);
    const saved = await again.save(d.id);
    expect(saved.process.name).toBe("Bracket, reviewed");
    expect(saved.process.setups.map((s) => s.wcs)).toEqual(["G54", "G55"]);
    // Saved drafts are gone after the next restart too.
    expect(new DraftService({ parts: r.parts, processes: r.processes, library: r.library, store: r.store }).get(d.id)).toBeUndefined();
  });

  it("own_wcs writes controller copies with G55 in the code (comments untouched) and commits them", async () => {
    const r = await rig();
    const part = await r.parts.import(r.src, undefined);
    const d = r.drafts.fromPart(part.id);
    r.drafts.answer(d.id, "q-wcs-g54", "own_wcs");
    const saved = await r.drafts.save(d.id);
    expect(saved.process.setups.map((s) => s.wcs)).toEqual(["G54", "G55"]);
    const copy = r.parts.readWorking(part.id, "bracket-op2-face.g55.nc").toString("utf8");
    expect(copy).toContain("G90 G21 G55");
    expect(copy).toContain("; bracket-op2-face: face side B");
    expect((await git(r.parts.path(part.id), ["ls-files"])).split("\n")).toEqual(expect.arrayContaining(["bracket-op2-face.g55.nc", "bracket-op2-finish.g55.nc", "process.yaml"]));
    expect(saved.process.ops.find((o) => o.id === "op50")).toMatchObject({ params: { zeroWcs: "G55" } });
  });

  it("leave on a setup that never re-zeroes: draftError in plain words, nothing committed", async () => {
    const r = await rig("repo-plate");
    const part = await r.parts.import(r.src, undefined);
    const before = await log(r.parts.path(part.id));
    const d = r.drafts.fromPart(part.id);
    r.drafts.answer(d.id, "q-wcs-g54", "leave");
    await expect(r.drafts.save(d.id)).rejects.toThrow("Setup 2 shares G54 with Setup 1 but never zeroes it before 'Face side B'. Add a probe step, or give Setup 2 its own WCS.");
    expect(await log(r.parts.path(part.id))).toEqual(before);
    // restore adds the guessed Z touch and then saves.
    r.drafts.answer(d.id, "q-wcs-g54", "restore");
    const saved = await r.drafts.save(d.id);
    expect(saved.process.ops.find((o) => o.title === "Zero G54 on the new side")).toBeDefined();
  });

  it("refuses a cut op whose file isn't in the repo", async () => {
    const r = await rig();
    const part = await r.parts.import(r.src, undefined);
    const d = r.drafts.fromPart(part.id);
    const edited: ProcessDraft = { ...d, ops: d.ops.map((o) => (o.op.id === "op30" ? { ...o, op: { ...(o.op as CutOp), file: "nope.nc" } } : o)) };
    r.drafts.update(edited);
    await expect(r.drafts.save(d.id)).rejects.toThrow("nope.nc isn't in the part's repo.");
  });
});

describe("draftSave, session origin", () => {
  async function sessionRig() {
    const r = await rig("repo-bracket", { now: () => at(11, 40) });
    const files = addM4Files(r.library);
    const ins = r.store.db.prepare("INSERT INTO events (ts, source, type, payload) VALUES (?, ?, ?, ?)");
    for (const e of m4Journal(files).rows) ins.run(e.ts, e.source, e.type, JSON.stringify(e.payload));
    return { ...r, files };
  }

  it("unanswered 'measured' blocks save until the expected value is filled; then a new Part with gcode/, process.yaml and PART.md", async () => {
    const r = await sessionRig();
    const d = r.drafts.fromSession(undefined, undefined);
    expect(d.selection).toEqual({ from: at(9, 58), to: at(11, 3) });
    await expect(r.drafts.save(d.id)).rejects.toThrow(/say what you measure and what it should be/);
    // The person fills in the measure step in the editor (draftUpdate).
    const now = r.drafts.get(d.id)!;
    const m = now.ops.find((o) => o.op.id === "op70")!.op as MeasureOp;
    const edited: ProcessDraft = { ...now, ops: now.ops.map((o) => (o.op.id === "op70" ? { ...o, op: { ...m, features: [{ ...m.features[0]!, nominal: 6, where: "thickness at the middle" }] } } : o)) };
    const upd = r.drafts.update(edited);
    expect((upd.ops.find((o) => o.op.id === "op75")!.op as AdjustOp).changes[0]!.expr).toBe("-(op70.thickness - 6)");
    const saved = await r.drafts.save(d.id);
    expect(saved.partId).toBe("bracket");
    expect(r.opened).toEqual(["bracket"]);
    const cwd = r.parts.path("bracket");
    expect(readFileSync(join(cwd, "gcode/bracket-op1-face-profile.nc"))).toEqual(Buffer.from(r.library.bytes(r.files.op1.id)));
    expect(readFileSync(join(cwd, "gcode/bracket-op2-flip-face.nc"))).toEqual(Buffer.from(r.library.bytes(r.files.op2.id)));
    const proc = parseProcessYaml(readFileSync(join(cwd, "process.yaml"), "utf8"), "bracket");
    expect(proc.ops.filter((o) => o.kind === "cut").map((o) => (o as CutOp).file)).toEqual(["gcode/bracket-op1-face-profile.nc", "gcode/bracket-op2-flip-face.nc", "gcode/bracket-op2-flip-face.nc"]);
    expect(saved.process.version).toBe(2); // v1 is the new Part's scaffolded template
    const brief = readFileSync(join(cwd, "PART.md"), "utf8");
    expect(brief).toMatch(/^# Bracket\n\nMade by the controller from your session on 2026-12-01, 09:58–11:03: 9 steps in 2 setups/);
    expect(brief).toContain("- 12 jog moves");
    expect((await log(cwd))[0]).toBe("process: drafted from the session on 2026-12-01");
  });

  it("a session draft whose library file is gone fails before creating a Part", async () => {
    const r = await sessionRig();
    const d = r.drafts.fromSession(undefined, undefined);
    r.drafts.answer(d.id, d.questions[0]!.id, "fixed");
    r.library.remove(r.files.op2.id);
    await expect(r.drafts.save(d.id)).rejects.toThrow("bracket-op2-flip-face.nc isn't in the file library any more, so it can't be copied into the part.");
    expect(await r.parts.list()).toHaveLength(0);
  });

  it("a new selection re-drafts the span (keeping the name)", async () => {
    const r = await sessionRig();
    const d = r.drafts.fromSession(undefined, undefined);
    const upd = r.drafts.update({ ...d, name: "Bracket B", selection: { from: at(10, 40), to: at(11, 3) } });
    expect(upd.id).toBe(d.id);
    expect(upd.name).toBe("Bracket B");
    expect(upd.ops.map((o) => o.op.title)).toEqual(["Load and clamp the stock", "Z probe, top", "Face", "Lower Z 0.15 mm (where from?)", "Face again at the lowered Z"]);
  });

  it("an empty span is a plain error", async () => {
    const r = await rig();
    expect(() => r.drafts.fromSession(undefined, undefined)).toThrow("Nothing in the journal for that span");
  });
});

// ---------------------------------------------------------------------------
// Copilot refinement with a mocked provider (never a real API)
// ---------------------------------------------------------------------------

function mockProvider(reply: (req: TurnRequest) => string | Error): Provider & { calls: TurnRequest[] } {
  const calls: TurnRequest[] = [];
  return {
    id: "mock:model",
    calls,
    userMessage: (text) => [{ role: "user", content: text }],
    toolResults: () => [],
    async turn(req) {
      calls.push(req);
      const r = reply(req);
      if (r instanceof Error) throw r;
      return { assistant: [], text: r, toolCalls: [], stop: "end_turn", stopDetail: undefined };
    },
  };
}

describe("refineDraft (copilot pass)", () => {
  const scan = scanPart(join(FIXTURES, "repo-bracket"));
  const heuristic = () => draftFromScan(scanPart(join(FIXTURES, "repo-bracket")), "bracket", "Bracket");
  const better = () => {
    const doc = YAML.parse(processToYaml(toProcess(heuristic().draft, "bracket"))) as { ops: { id: string; title: string; passIf?: unknown }[] };
    doc.ops.find((o) => o.id === "op100")!.title = "Deburr, bag and label";
    return { process: doc, sources: { op100: [{ kind: "readme", path: "README.md", line: 18, text: "Deburr, bag." }], op30: [{ kind: "header", path: "bracket-op1-profile.nc", line: 5 }] }, guesses: ["op50"], notes: "Line 17 is the measurement." };
  };

  it("uses a valid answer: validated ops, cited sources, guesses, the copilot recorded", async () => {
    const p = mockProvider(() => "```json\n" + JSON.stringify(better()) + "\n```");
    const r = await refineDraft(p, scan, heuristic());
    expect(r.used).toBe("copilot");
    expect(r.error).toBeUndefined();
    expect(r.x.ctx.drafter).toBe("copilot");
    expect(r.x.draft.ops.find((o) => o.op.id === "op100")).toMatchObject({ op: { title: "Deburr, bag and label" }, source: [{ kind: "readme", line: 18 }, { kind: "copilot" }] });
    expect(r.x.draft.ops.find((o) => o.op.id === "op50")!.guess).toBe(true);
    expect(r.x.draft.questions.map((q) => q.id)).toEqual(["q-wcs-g54"]);
    expect(r.x.draft.found?.readme?.lines.filter((l) => l.used).map((l) => l.n)).toEqual([18]);
    // The prompt carried the scan, the README lines and the heuristic draft; no tools.
    expect(p.calls[0]!.tools).toEqual([]);
    expect(JSON.stringify(p.calls[0]!.history)).toContain("17: Should be 6.00");
  });

  const fallbacks: [string, () => string | Error, RegExp][] = [
    ["not JSON", () => "Sure! Here's the process.", /wasn't JSON/],
    ["wrong shape", () => JSON.stringify({ steps: [] }), /didn't match the draft format/],
    ["invalid process (shared WCS, no re-zero)", () => {
      const b = better();
      (b.process as { ops: { id: string }[] }).ops = (b.process as { ops: { id: string }[] }).ops.filter((o) => o.id !== "op50");
      return JSON.stringify(b);
    }, /didn't validate:[\s\S]*never zeroes it/],
    ["an invented file", () => {
      const b = better();
      (b.process as { ops: { id: string; file?: string }[] }).ops.find((o) => o.id === "op30")!.file = "made-up.nc";
      return JSON.stringify(b);
    }, /files that aren't in the repo: made-up\.nc/],
    ["a failed call", () => new Error("overloaded"), /model call failed: overloaded/],
  ];
  for (const [name, reply, re] of fallbacks) {
    it(`falls back to the heuristic draft on ${name}`, async () => {
      const h = heuristic();
      const r = await refineDraft(mockProvider(reply), scan, h);
      expect(r.used).toBe("heuristic");
      expect(r.error).toMatch(re);
      expect(r.x).toBe(h);
    });
  }

  it("falls back with no provider configured", async () => {
    const h = heuristic();
    expect(await refineDraft(undefined, scan, h)).toMatchObject({ used: "heuristic", error: "no AI provider configured" });
  });

  it("DraftService.refine replaces the draft unless the person changed it meanwhile", async () => {
    const r = await rig("repo-bracket", { provider: () => mockProvider(() => JSON.stringify(better())) });
    const part = await r.parts.import(r.src, undefined);
    const d = r.drafts.fromPart(part.id);
    const refined = await r.drafts.refine(d.id);
    expect(refined?.id).toBe(d.id);
    expect(r.drafts.drafter(d.id)).toBe("copilot");
    expect(r.drafts.get(d.id)!.ops.find((o) => o.op.id === "op100")!.op.title).toBe("Deburr, bag and label");

    const d2 = r.drafts.fromPart(part.id);
    const pending = r.drafts.refine(d2.id);
    r.drafts.answer(d2.id, "q-wcs-g54", "leave"); // the person acted first
    expect(await pending).toBeUndefined();
    expect(r.drafts.drafter(d2.id)).toBe("heuristic");
    expect(existsSync(join(r.parts.path(part.id), "process.yaml"))).toBe(false);
  });
});
