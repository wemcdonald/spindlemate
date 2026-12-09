import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { clip, copilotCodeTools, repoPath, runSandboxed } from "../src/projects/codeTools.js";
import { git } from "../src/projects/git.js";
import { PartStore } from "../src/projects/parts.js";
import { ProcessVersions } from "../src/projects/process.js";
import type { Projects } from "../src/projects/index.js";
import { Store } from "../src/store.js";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

async function rig(opts: { enabled?: boolean; running?: string } = {}) {
  const data = realpathSync(mkdtempSync(join(tmpdir(), "mc-code-")));
  const store = new Store(":memory:");
  const parts = new PartStore({ dir: join(data, "parts"), processes: new ProcessVersions(store.db) });
  const part = await parts.create("Gadget");
  writeFileSync(join(data, "secret.txt"), "hunter2");
  const projects = {
    parts,
    agents: { partOf: () => part.id, openPart: part.id },
    runs: { activeFiles: () => (opts.running ? [{ runId: "r", opId: "op20", path: opts.running, running: true }] : []) },
  } as unknown as Projects;
  const tools = copilotCodeTools({ projects, enabled: () => opts.enabled ?? true, dataDir: data });
  const call = async (name: string, input: unknown) => tools.find((t) => t.name === name)!.call(input, { conversationId: "c" });
  cleanups.push(() => {
    store.close();
    rmSync(data, { recursive: true, force: true });
  });
  return { data, root: parts.path(part.id), call, parts, id: part.id };
}

describe("copilot code tools", () => {
  it("paths stay inside the Part and out of .git", () => {
    expect(repoPath("./gcode/a.nc")).toBe("gcode/a.nc");
    expect(() => repoPath("../x")).toThrow(/outside/);
    expect(() => repoPath("/etc/passwd")).toThrow(/outside/);
    expect(() => repoPath(".git/config")).toThrow(/\.git/);
    expect(clip("x".repeat(100), 20)).toMatch(/characters cut/);
  });

  it("write, edit, commit: the change lands on the controller branch", async () => {
    const r = await rig();
    expect(await r.call("part_write_file", { path: "scripts/gen.py", content: "print('a')\n" })).toMatchObject({ ok: true, result: { created: true } });
    expect(await r.call("part_edit_file", { path: "scripts/gen.py", old_string: "'a'", new_string: "'b'" })).toMatchObject({ ok: true });
    expect(readFileSync(join(r.root, "scripts/gen.py"), "utf8")).toBe("print('b')\n");
    expect(await r.call("part_edit_file", { path: "scripts/gen.py", old_string: "nope", new_string: "x" })).toMatchObject({ ok: false, error: expect.stringMatching(/not found/) });
    const c = await r.call("part_git", { action: "commit", message: "Add the generator" });
    expect(c).toMatchObject({ ok: true, result: { files: ["scripts/gen.py"] } });
    expect(await git(r.root, ["log", "-1", "--format=%s"])).toMatch(/Add the generator/);
    expect(await r.call("part_git", { action: "commit", message: "again" })).toMatchObject({ ok: true, result: { note: "Nothing to commit" } });
  });

  it("refuses writes when Will turned it off, and to a running op's file", async () => {
    const off = await rig({ enabled: false });
    expect(await off.call("part_write_file", { path: "a.txt", content: "x" })).toMatchObject({ ok: false, error: expect.stringMatching(/turned this off/) });
    expect(await off.call("part_git", { action: "status" })).toMatchObject({ ok: true });
    const busy = await rig({ running: "gcode/cut.nc" });
    expect(await busy.call("part_write_file", { path: "gcode/cut.nc", content: "G0" })).toMatchObject({ ok: false, error: expect.stringMatching(/running now/) });
  });

  it.runIf(process.platform === "darwin")("part_run: runs in the Part, writes only there, can't read the controller's data", async () => {
    const r = await rig();
    const res = await r.call("part_run", { command: `echo hi > made.txt; echo out > ${join(r.data, "escape.txt")} || echo WRITE-DENIED; cat ${join(r.data, "secret.txt")} || echo READ-DENIED; pwd` });
    expect(res.ok).toBe(true);
    const out = (res as { result: { output: string; exitCode: number; uncommitted: string[] } }).result;
    expect(existsSync(join(r.root, "made.txt"))).toBe(true);
    expect(existsSync(join(r.data, "escape.txt"))).toBe(false);
    expect(out.output).toMatch(/WRITE-DENIED/);
    expect(out.output).toMatch(/READ-DENIED/);
    expect(out.output).not.toMatch(/hunter2/);
    expect(out.uncommitted.join(" ")).toMatch(/made\.txt/);
  });

  it.runIf(process.platform === "darwin")("a command that runs too long is killed", async () => {
    const d = realpathSync(mkdtempSync(join(tmpdir(), "mc-sbx-")));
    mkdirSync(join(d, "part"));
    cleanups.push(() => rmSync(d, { recursive: true, force: true }));
    const r = await runSandboxed(join(d, "part"), d, join(d, "data"), "sleep 5", 1);
    expect(r.timedOut).toBe(true);
  });
});
