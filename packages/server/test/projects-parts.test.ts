import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Store } from "../src/store.js";
import { git } from "../src/projects/git.js";
import { globToRegExp, parseFacts, PartStore, safeRepoPath, type ActiveFileUse } from "../src/projects/parts.js";
import { ProcessVersions } from "../src/projects/process.js";
import { createDemoPart, DEMO_FILES } from "../src/projects/demo.js";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

function tmp(prefix: string) {
  const d = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
}

function setup(active: ActiveFileUse[] = []) {
  const store = new Store(":memory:");
  cleanups.push(() => store.close());
  const processes = new ProcessVersions(store.db);
  const uses = { list: active };
  const parts = new PartStore({ dir: tmp("mc-parts-"), processes, activeFiles: () => uses.list });
  return { store, processes, parts, uses };
}

/** An upstream "design session" repo with a bare remote the controller clones from. */
async function upstream() {
  const work = tmp("mc-design-");
  const bare = tmp("mc-bare-");
  await git(bare, ["init", "-q", "--bare", "-b", "main"]);
  await git(work, ["init", "-q", "-b", "main"]);
  for (const [p, body] of Object.entries(DEMO_FILES)) {
    mkdirSync(join(work, p, ".."), { recursive: true });
    writeFileSync(join(work, p), body);
  }
  writeFileSync(join(work, "part.yaml"), "name: Menorah insert\nmaterial: brass\n");
  await git(work, ["add", "-A"]);
  await git(work, ["commit", "-q", "-m", "Initial part"]);
  await git(work, ["remote", "add", "origin", bare]);
  await git(work, ["push", "-q", "origin", "main"]);
  const commit = async (files: Record<string, string>, msg: string) => {
    for (const [p, body] of Object.entries(files)) writeFileSync(join(work, p), body);
    await git(work, ["add", "-A"]);
    await git(work, ["commit", "-q", "-m", msg]);
    await git(work, ["push", "-q", "origin", "main"]);
  };
  return { work, bare, commit };
}

describe("PartStore: local parts", () => {
  it("creates a controller-owned repo with scaffolded files and a valid process", async () => {
    const { parts } = setup();
    const d = await parts.create("Bracket v2");
    expect(d.id).toBe("bracket-v2");
    expect(d.origin).toEqual({ kind: "local" });
    expect(d.manifest.name).toBe("Bracket v2");
    expect(d.briefMarkdown).toMatch(/# Bracket v2/);
    expect(d.processes).toEqual([{ id: "bracket-v2:main", name: "Bracket v2", version: 1, ops: 1 }]);
    expect(d.files.map((f) => f.path)).toEqual(expect.arrayContaining(["PART.md", "part.yaml", "process.yaml", "facts.md"]));
    expect((await git(parts.path(d.id), ["rev-parse", "--abbrev-ref", "HEAD"])).trim()).toBe("controller");
    const again = await parts.create("Bracket v2");
    expect(again.id).toBe("bracket-v2-2");
    expect((await parts.list()).map((p) => p.id)).toEqual(["bracket-v2", "bracket-v2-2"]);
  });

  it("demo part: gcode files get md5s, facts are appended and committed", async () => {
    const { parts } = setup();
    const d = await createDemoPart(parts);
    expect(d.id).toBe("menorah-insert");
    const g = d.files.filter((f) => f.kind === "gcode");
    expect(g.map((f) => f.path)).toEqual(["gcode/menorah-setup1-dish-hole.nc", "gcode/menorah-setup2-finish.nc", "gcode/menorah-setup2-rough.nc"]);
    expect(g.every((f) => /^[0-9a-f]{32}$/.test(f.md5 ?? ""))).toBe(true);
    expect(d.processes[0]).toMatchObject({ id: "menorah-insert:main", ops: 8 });
    const fact = await parts.addFact(d.id, "T2 finishes 0.13 under on the stem;\nbias -0.065/side", ["tool:T2", "feature:stem_d"], "copilot");
    expect(fact.text).toBe("T2 finishes 0.13 under on the stem; bias -0.065/side");
    const facts = parts.facts(d.id);
    expect(facts.at(-1)).toMatchObject({ id: fact.id, tags: ["tool:T2", "feature:stem_d"], source: "copilot" });
    const log = await git(parts.path(d.id), ["log", "-1", "--format=%s|%an", "--", "facts.md"]);
    expect(log.trim()).toBe("fact: T2 finishes 0.13 under on the stem; bias -0.065/side|Makera Controller");
    expect((await git(parts.path(d.id), ["status", "--porcelain"])).trim()).toBe("");
  });

  it("refuses path traversal and reading .git", async () => {
    const { parts } = setup();
    const d = await parts.create("p");
    expect(() => parts.readWorking(d.id, "../../etc/passwd")).toThrow(/outside the part/);
    expect(() => parts.readWorking(d.id, "/etc/passwd")).toThrow(/outside the part/);
    expect(() => parts.readWorking(d.id, ".git/config")).toThrow(/\.git/);
    symlinkSync("/etc", join(parts.path(d.id), "link"));
    expect(() => parts.readWorking(d.id, "link/hosts")).toThrow(/outside the part/);
    await expect(parts.readAt(d.id, "HEAD", "../x")).rejects.toThrow(/outside/);
    await expect(parts.readAt(d.id, "HEAD; rm -rf", "PART.md")).rejects.toThrow(/Invalid commit/);
    expect(() => parts.path("../evil")).toThrow(/Invalid part id/);
    expect(safeRepoPath("gcode/./a.nc")).toBe("gcode/a.nc");
  });

  it("saveProcess writes, commits and versions; invalid processes are refused", async () => {
    const { parts, processes } = setup();
    const d = await createDemoPart(parts);
    const p = processes.latest("menorah-insert:main")!;
    const edited = { ...p, ops: p.ops.map((o) => (o.id === "op60" && o.kind === "measure" ? { ...o, features: o.features.map((f) => ({ ...f, tolMinus: 0.02, tolPlus: 0.02 })) } : o)) };
    const saved = await parts.saveProcess(edited);
    expect(saved.version).toBe(p.version + 1);
    const log = await git(parts.path(d.id), ["log", "-1", "--format=%s"]);
    expect(log.trim()).toBe("process: edit Menorah insert");
    const broken = { ...p, ops: [...p.ops, { ...p.ops[0]!, id: "op10" }] };
    await expect(parts.saveProcess(broken)).rejects.toThrow(/Another step already has the id "op10"/);
  });

  it("local parts can't fetch or push", async () => {
    const { parts } = setup();
    const d = await parts.create("p");
    await expect(parts.fetch(d.id)).rejects.toThrow(/local part/);
    await expect(parts.push(d.id)).rejects.toThrow(/local part/);
  });
});

describe("PartStore: imported parts", () => {
  it("imports from a path, tracks the branch, fetch shows a diff summary, pull fast-forwards and versions", async () => {
    const up = await upstream();
    const { parts, processes, uses } = setup();
    const d = await parts.import(up.bare, undefined);
    expect(d.id).toMatch(/^mc-bare-/);
    expect(d.origin).toEqual({ kind: "git", url: up.bare, branch: "main" });
    expect(d.processes[0]?.version).toBe(1);
    expect(await parts.fetch(d.id)).toEqual({ partId: d.id, commits: [], changedFiles: [], affectsOps: [] });

    await up.commit({ "gcode/menorah-setup2-rough.nc": "( new rough )\nG55\nM2\n", "NOTES.md": "new\n" }, "Re-post rough with entry layers");
    uses.list = [
      { runId: "run-1", opId: "op50", path: "gcode/menorah-setup2-rough.nc", running: false },
      { runId: "run-1", opId: "op80", path: "gcode/menorah-setup2-finish.nc", running: false },
    ];
    const u = await parts.fetch(d.id);
    expect(u.commits.map((c) => c.subject)).toEqual(["Re-post rough with entry layers"]);
    expect(u.changedFiles).toEqual([
      { path: "NOTES.md", change: "added" },
      { path: "gcode/menorah-setup2-rough.nc", change: "modified" },
    ]);
    expect(u.affectsOps).toEqual([{ runId: "run-1", opId: "op50", path: "gcode/menorah-setup2-rough.nc" }]);
    expect((await parts.summary(d.id)).behind).toBe(1);
    // fetch changed nothing in the working copy
    expect(parts.readWorking(d.id, "gcode/menorah-setup2-rough.nc").toString()).toBe(DEMO_FILES["gcode/menorah-setup2-rough.nc"]);

    const r = await parts.pull(d.id);
    expect(r.mode).toBe("fast_forward");
    expect(r.newVersion).toBe(true);
    expect(r.process?.version).toBe(2);
    expect(processes.get(`${d.id}:main`, 1)).toBeDefined(); // runs pinned to v1 keep reading v1's commit
    expect(parts.readWorking(d.id, "gcode/menorah-setup2-rough.nc").toString()).toMatch(/new rough/);
    expect((await parts.summary(d.id)).behind).toBe(0);
  });

  it("refuses to pull when dirty or when it would change the running op's file", async () => {
    const up = await upstream();
    const { parts, uses } = setup();
    const d = await parts.import(up.bare, "main");
    await up.commit({ "gcode/menorah-setup2-rough.nc": "( v2 )\n" }, "v2");
    await parts.fetch(d.id);
    uses.list = [{ runId: "run-1", opId: "op50", path: "gcode/menorah-setup2-rough.nc", running: true }];
    await expect(parts.pull(d.id)).rejects.toThrow(/op50 .* is running gcode\/menorah-setup2-rough.nc/);
    uses.list = [];
    writeFileSync(join(parts.path(d.id), "PART.md"), "local edit\n");
    await expect(parts.pull(d.id)).rejects.toThrow(/uncommitted changes/);
    await git(parts.path(d.id), ["checkout", "--", "PART.md"]);
    expect((await parts.pull(d.id)).mode).toBe("fast_forward");
  });

  it("controller commits go to the controller branch; pull merges upstream; push never forces", async () => {
    const up = await upstream();
    const { parts } = setup();
    const d = await parts.import(up.bare, "main");
    await parts.addFact(d.id, "Bars come out tilted 0.6-0.75 deg after setup 1", ["fixture:vise"], "run");
    expect((await parts.summary(d.id)).ahead).toBe(1);
    await up.commit({ "PART.md": "# Menorah insert\n\nUpdated brief\n" }, "Brief update");
    await parts.fetch(d.id);
    const r = await parts.pull(d.id);
    expect(r.mode).toBe("merge");
    expect(parts.readWorking(d.id, "PART.md").toString()).toMatch(/Updated brief/);
    expect(parts.facts(d.id).at(-1)?.text).toMatch(/tilted/);

    const pushed = await parts.push(d.id);
    expect(pushed.pushed).toBeGreaterThan(0);
    expect((await git(up.bare, ["log", "-1", "--format=%s", "controller"])).trim()).toMatch(/Merge origin\/main/);
    expect((await parts.summary(d.id)).ahead).toBe(0);
    expect((await git(up.bare, ["log", "-1", "--format=%s", "main"])).trim()).toBe("Brief update");

    // Someone else moved origin/controller: our push must be refused, not forced.
    const other = tmp("mc-other-");
    await git(other, ["clone", "-q", "--branch", "controller", up.bare, "."]);
    writeFileSync(join(other, "x.md"), "x\n");
    await git(other, ["add", "-A"]);
    await git(other, ["commit", "-q", "-m", "other"]);
    await git(other, ["push", "-q", "origin", "controller"]);
    await parts.addFact(d.id, "another fact", [], "ui");
    await expect(parts.push(d.id)).rejects.toThrow(/never forced/);
  });

  it("rejects option-looking URLs and bad branch names", async () => {
    const { parts } = setup();
    await expect(parts.import("--upload-pack=touch /tmp/pwned", undefined)).rejects.toThrow(/Invalid/);
    await expect(parts.import("ext::sh -c touch% /tmp/pwned", undefined)).rejects.toThrow(/ext::/);
    await expect(parts.import("/tmp/x", "--evil")).rejects.toThrow(/Invalid branch/);
  });
});

describe("helpers", () => {
  it("globs", () => {
    expect(globToRegExp("gcode/**/*.nc").test("gcode/a.nc")).toBe(true);
    expect(globToRegExp("gcode/**/*.nc").test("gcode/x/y/a.nc")).toBe(true);
    expect(globToRegExp("gcode/*.nc").test("gcode/x/a.nc")).toBe(false);
    expect(globToRegExp("*.nc").test("a.nc.bak")).toBe(false);
  });
  it("parses hand-written facts too", () => {
    const f = parseFacts("# Facts\n\n- 2026-11-30T10:00:00.000Z [run] (tool:T2) T2 bias <!-- fact:abc -->\n- written by hand\nnot a fact\n");
    expect(f).toHaveLength(2);
    expect(f[0]).toMatchObject({ id: "abc", source: "run", tags: ["tool:T2"], text: "T2 bias" });
    expect(f[1]).toMatchObject({ text: "written by hand", tags: [] });
  });
});
