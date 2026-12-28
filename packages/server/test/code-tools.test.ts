import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { analyzeGcode } from "../src/analyze.js";
import { JobFiles } from "../src/jobFiles.js";
import { Library } from "../src/library.js";
import { clip, cliReadGuardProfile, CodeAsks, copilotCodeTools, listedCommand, repoPath, runSandboxed } from "../src/projects/codeTools.js";
import { spawnSync } from "node:child_process";
import type { CodeAsk, CodePush } from "@spindlemate/protocol";
import { git } from "../src/projects/git.js";
import { PartStore } from "../src/projects/parts.js";
import { ProcessVersions } from "../src/projects/process.js";
import type { Projects } from "../src/projects/index.js";
import { Store } from "../src/store.js";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

async function rig(opts: { enabled?: boolean; running?: string; ask?: CodeAsk; push?: CodePush; network?: boolean; jobFiles?: JobFiles } = {}) {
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
  const asks = new CodeAsks();
  const tools = copilotCodeTools({ projects, enabled: () => opts.enabled ?? true, ask: () => opts.ask ?? "never", push: () => opts.push ?? "controller", network: () => opts.network ?? true, asks, dataDir: data, jobFiles: opts.jobFiles });
  const call = async (name: string, input: unknown) => tools.find((t) => t.name === name)!.call(input, { conversationId: "c" });
  cleanups.push(() => {
    store.close();
    rmSync(data, { recursive: true, force: true });
  });
  return { data, root: parts.path(part.id), call, parts, id: part.id, asks };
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

  it("the usual commands run without asking; anything compound or unusual is not on the list", () => {
    expect(listedCommand("uv run python hardware/generate_gcode.py")).toBe(true);
    expect(listedCommand(".venv/bin/python gen.py")).toBe(true);
    expect(listedCommand("git status")).toBe(true);
    expect(listedCommand("git push")).toBe(false);
    expect(listedCommand("rm -rf build")).toBe(false);
    expect(listedCommand("python gen.py && rm x")).toBe(false);
    expect(listedCommand("cat a > b")).toBe(false);
    expect(listedCommand("echo $(id)")).toBe(false);
  });

  it.runIf(process.platform === "darwin")("ask mode: part_run waits for Will; declined doesn't run, approved does, a stopped turn withdraws it", async () => {
    const r = await rig({ ask: "changed" });
    // listed: runs straight away
    expect(await r.call("part_run", { command: "ls" })).toMatchObject({ ok: true });
    expect(r.asks.list()).toHaveLength(0);
    // a command the copilot wrote: waits; declined
    const p1 = r.call("part_run", { command: "echo one > one.txt" });
    await new Promise((res) => setTimeout(res, 20));
    expect(r.asks.list()).toMatchObject([{ command: "echo one > one.txt", conversationId: "c" }]);
    r.asks.answer(r.asks.list()[0]!.id, false);
    expect(await p1).toMatchObject({ ok: false, error: expect.stringMatching(/said not to run it/) });
    expect(existsSync(join(r.root, "one.txt"))).toBe(false);
    // approved
    const p2 = r.call("part_run", { command: "echo two > two.txt" });
    await new Promise((res) => setTimeout(res, 20));
    r.asks.answer(r.asks.list()[0]!.id, true);
    expect(await p2).toMatchObject({ ok: true, result: { approvedByWill: true } });
    expect(existsSync(join(r.root, "two.txt"))).toBe(true);
    // withdrawn when the turn is stopped
    const p3 = r.call("part_run", { command: "echo three > three.txt" });
    await new Promise((res) => setTimeout(res, 20));
    expect(r.asks.cancelConversation("c")).toBe(1);
    expect(await p3).toMatchObject({ ok: false, error: expect.stringMatching(/withdrawn/) });
  });

  it("only code it changed: Will's code runs, the copilot's code or inline code asks", async () => {
    const r = await rig({ ask: "changed" });
    const ask = async (command: string) => {
      const p = r.call("part_run", { command });
      await new Promise((res) => setTimeout(res, 30));
      const a = r.asks.list()[0];
      if (a) r.asks.answer(a.id, false);
      await p;
      return a;
    };
    expect(listedCommand("python3 -c 'print(1)'")).toBe(false);
    expect(listedCommand("python -m pytest -q")).toBe(true);
    // a new script from the copilot: running it asks, naming the file
    await r.call("part_write_file", { path: "gen.py", content: "print('hi')\n" });
    expect(await ask("python3 gen.py")).toMatchObject({ reason: expect.stringMatching(/copilot changed/), changed: ["gen.py"] });
    // still asks after the copilot commits it
    await r.call("part_git", { action: "commit", message: "Add gen" });
    expect(await ask("python3 gen.py")).toMatchObject({ changed: ["gen.py"] });
    // Will commits (his own commit on top): now it's his code and runs without asking
    await git(r.root, ["commit", "--allow-empty", "-q", "-m", "Reviewed gen.py"]);
    expect(await ask("python3 gen.py")).toBeUndefined();
    // inline code always asks
    expect(await ask("python3 -c 'print(1)'")).toMatchObject({ reason: expect.stringMatching(/wrote this command/) });
  });

  it("part_gcode_to_machine: sends the committed file to the library and card, refuses uncommitted changes", async () => {
    const store = new Store(":memory:");
    const libDir = mkdtempSync(join(tmpdir(), "mc-lib-"));
    cleanups.push(() => {
      store.close();
      rmSync(libDir, { recursive: true, force: true });
    });
    const library = new Library(store.db, libDir, analyzeGcode);
    const card = new Map<string, string>();
    const driver = {
      lastStatus: undefined,
      homed: true,
      upload: async (path: string, bytes: Uint8Array) => {
        const md5 = createHash("md5").update(bytes).digest("hex");
        const skipped = card.get(path) === md5;
        card.set(path, md5);
        return { skipped };
      },
    };
    let busy: string | undefined;
    const jobFiles = new JobFiles({ driver, library, busy: () => busy, listSd: async () => [...card.keys()].map((k) => ({ name: k.slice(k.lastIndexOf("/") + 1), isDir: false, size: 1 }) as never) });
    // a stale library copy of the same name, like the one Will hit
    library.add("cut.nc", new TextEncoder().encode("G0 X0\nG1 Z-0.15 F200\n"));
    const r = await rig({ jobFiles });
    mkdirSync(join(r.root, "gcode"), { recursive: true });
    writeFileSync(join(r.root, "gcode", "cut.nc"), "G0 X0\nG1 Z-0.02 F100\n");
    expect(await r.call("part_gcode_to_machine", { path: "gcode/cut.nc" })).toMatchObject({ ok: false, error: expect.stringMatching(/uncommitted/) });
    await r.call("part_git", { action: "commit", message: "Mask depth" });
    const want = createHash("md5").update("G0 X0\nG1 Z-0.02 F100\n").digest("hex");
    const sent = await r.call("part_gcode_to_machine", { path: "gcode/cut.nc" });
    expect(sent).toMatchObject({ ok: true, result: { md5: want, library: { name: "cut.nc", added: true }, sd: { path: "/sd/gcodes/cut.nc", sent: true }, olderLibraryCopies: [expect.anything()] } });
    expect(card.get("/sd/gcodes/cut.nc")).toBe(want);
    // picking by name now gets the new copy
    expect(jobFiles.find("cut.nc").md5).toBe(want);
    // again: nothing re-sent, the card already matches
    expect(await r.call("part_gcode_to_machine", { path: "gcode/cut.nc" })).toMatchObject({ ok: true, result: { library: { added: false }, sd: { sent: false } } });
    busy = "A job is running";
    expect(await r.call("part_gcode_to_machine", { path: "gcode/cut.nc" })).toMatchObject({ ok: false, error: expect.stringMatching(/can't be written now/) });
  });

  it("push follows the setting: off refuses", async () => {
    const r = await rig({ push: "off" });
    expect(await r.call("part_git", { action: "push" })).toMatchObject({ ok: false, error: expect.stringMatching(/turned pushing off/) });
  });

  it.runIf(process.platform === "darwin")("network off: the sandbox can't connect out", async () => {
    const d = realpathSync(mkdtempSync(join(tmpdir(), "mc-net-")));
    mkdirSync(join(d, "part"));
    cleanups.push(() => rmSync(d, { recursive: true, force: true }));
    const cmd = `python3 -c "import socket; s=socket.create_connection(('1.1.1.1', 53), timeout=3); print('CONNECTED')" || echo BLOCKED`;
    const off = await runSandboxed(join(d, "part"), d, join(d, "data"), cmd, 20, false);
    expect(off.output).toMatch(/BLOCKED/);
    expect(off.output).not.toMatch(/^CONNECTED$/m);
  });

  it.runIf(process.platform === "darwin")("in the sandbox: folders above the Part can be checked but not read, and here-documents work", async () => {
    const d = realpathSync(mkdtempSync(join(tmpdir(), "mc-anc-")));
    cleanups.push(() => rmSync(d, { recursive: true, force: true }));
    const data = join(d, "data");
    mkdirSync(join(data, "parts", "p"), { recursive: true });
    mkdirSync(join(data, "sandbox", "p"), { recursive: true });
    writeFileSync(join(data, "events.db"), "secret");
    const cmd = [
      `python3 -c "import os; print('REAL', os.path.realpath('.')); os.makedirs(os.environ['TMPDIR'] + '/a/b', exist_ok=True); print('MADE')"`,
      `cat ${join(data, "events.db")} || echo NOREAD`,
      `ls ${data} || echo NOLIST`,
      "cat <<EOF\nHEREDOC\nEOF",
    ].join("; ");
    const r = await runSandboxed(join(data, "parts", "p"), join(data, "sandbox", "p"), data, cmd, 20);
    expect(r.output).toMatch(/REAL .*parts\/p/);
    expect(r.output).toMatch(/MADE/);
    expect(r.output).toMatch(/NOREAD/);
    expect(r.output).not.toMatch(/secret/);
    expect(r.output).toMatch(/NOLIST/);
    expect(r.output).toMatch(/HEREDOC/);
  });

  it.runIf(process.platform === "darwin")("a CLI under the read guard can't read the controller's data, but can read its own folder", () => {
    const d = realpathSync(mkdtempSync(join(tmpdir(), "mc-guard-")));
    cleanups.push(() => rmSync(d, { recursive: true, force: true }));
    mkdirSync(join(d, "data", "copilot-cli", "codex"), { recursive: true });
    writeFileSync(join(d, "data", "events.db"), "secret");
    writeFileSync(join(d, "data", "copilot-cli", "codex", "mine.txt"), "ok");
    const prof = cliReadGuardProfile(join(d, "data"), join(d, "data", "copilot-cli", "codex"));
    const r = spawnSync("/usr/bin/sandbox-exec", ["-p", prof, "/bin/sh", "-c", `cat ${join(d, "data", "events.db")} || echo DENIED; cat ${join(d, "data", "copilot-cli", "codex", "mine.txt")}`], { encoding: "utf8" });
    expect(r.stdout).toMatch(/DENIED/);
    expect(r.stdout).not.toMatch(/secret/);
    expect(r.stdout).toMatch(/ok/);
  });
});
