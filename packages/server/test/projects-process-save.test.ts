import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import type { ClientMessage, Process, ServerMessage } from "@spindlemate/protocol";
import { git } from "../src/projects/git.js";
import { registerProjects } from "../src/projects/register.js";
import { rig } from "./support/scripted.js";
import { FakeJobs, projectsRig } from "./support/projects.js";

/** processSave from the step editor: creates process.yaml when a Part has none, refuses with plain, mappable problems. */

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

function tmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
}

/** A repo like menorah-cup: G-code and a README, no process.yaml. */
async function repoWithoutProcess(): Promise<string> {
  const work = tmp("mc-noproc-");
  const bare = tmp("mc-noproc-bare-");
  await git(bare, ["init", "-q", "--bare", "-b", "main"]);
  await git(work, ["init", "-q", "-b", "main"]);
  writeFileSync(join(work, "README.md"), "# Cup\n\n1. Clamp the blank\n2. Run op1\n");
  writeFileSync(join(work, "cup-op1.nc"), "G21 G90 G54\nG0 Z5\nM30\n");
  await git(work, ["add", "-A"]);
  await git(work, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "files"]);
  await git(work, ["remote", "add", "origin", bare]);
  await git(work, ["push", "-q", "origin", "main"]);
  return bare;
}

async function setup() {
  const r = rig();
  cleanups.push(r.cleanup);
  const pr = projectsRig({ store: r.store, plans: r.plans, jobs: new FakeJobs(r.library), library: r.library, machine: { connection: "connected", lastStatus: r.driver.lastStatus, homed: true } });
  cleanups.push(pr.cleanup);
  const app = Fastify();
  cleanups.push(() => app.close());
  const sent: ServerMessage[] = [];
  const ext = registerProjects(app, pr.projects, { broadcast: (m) => sent.push(m) });
  const replies: ServerMessage[] = [];
  const h = (m: ClientMessage) => ext.handle(m, (x) => replies.push(x));
  return { p: pr.projects, sent, replies, h };
}

function fromScratch(partId: string, ops: Process["ops"]): Process {
  return {
    id: `${partId}:main`,
    partId,
    name: "Cup",
    version: 0,
    setups: [{ id: "setup1", name: "Setup 1", fixtureId: undefined, wcs: "G54", stock: undefined, clearanceZ: undefined, model: undefined }],
    ops,
  };
}

const base = { setupId: "setup1", requires: [], passIf: [], notes: undefined };

describe("processSave", () => {
  it("creates process.yaml for an imported Part that has none, and commits it", async () => {
    const s = await setup();
    const d = await s.p.parts.import(await repoWithoutProcess(), "main");
    const yamlPath = join(s.p.parts.path(d.id), "process.yaml");
    expect(existsSync(yamlPath)).toBe(false);
    expect(s.p.processes.forPart(d.id)).toEqual([]);
    const proc = fromScratch(d.id, [
      { ...base, id: "op10", label: "Op 10", title: "Clamp the blank", kind: "manual", checklist: ["Clamp the blank in the vise"] },
      { ...base, id: "op20", label: "Op 20", title: "Run op1", kind: "cut", file: "cup-op1.nc", segment: undefined, expect: [] },
    ]);
    expect(await s.h({ type: "processSave", process: proc })).toBe(true);
    expect(s.replies.filter((m) => m.type === "notify")).toEqual([]);
    const saved = s.sent.find((m) => m.type === "process");
    if (saved?.type !== "process") throw new Error("no process broadcast");
    expect(saved.process).toMatchObject({ id: `${d.id}:main`, version: 1, partId: d.id });
    expect(saved.process.ops.map((o) => o.title)).toEqual(["Clamp the blank", "Run op1"]);
    expect(readFileSync(yamlPath, "utf8")).toMatch(/title: Clamp the blank/);
    expect((await git(s.p.parts.path(d.id), ["log", "-1", "--format=%s"])).trim()).toBe("process: edit Cup");
    expect(s.p.processes.forPart(d.id).map((x) => x.version)).toEqual([1]);
  });

  it("refuses a step whose file isn't in the Part, naming the step, without writing anything", async () => {
    const s = await setup();
    const d = await s.p.parts.import(await repoWithoutProcess(), "main");
    const head = (await git(s.p.parts.path(d.id), ["rev-parse", "HEAD"])).trim();
    const proc = fromScratch(d.id, [
      { ...base, id: "op10", label: "Op 10", title: "Clamp", kind: "manual", checklist: ["Clamp"] },
      { ...base, id: "op20", label: "Op 20", title: "Face", kind: "cut", file: "gcode/missing.nc", segment: undefined, expect: [] },
    ]);
    await s.h({ type: "processSave", process: proc });
    const n = s.replies.find((m) => m.type === "notify");
    expect(n).toMatchObject({ level: "error", title: "Process not saved" });
    if (n?.type !== "notify") throw new Error("no notify");
    expect(n.body).toBe('Step 2 (op20) "Face": The G-code file "gcode/missing.nc" isn\'t in the Part (or isn\'t committed yet). Pick one of the Part\'s G-code files.');
    expect(existsSync(join(s.p.parts.path(d.id), "process.yaml"))).toBe(false);
    expect((await git(s.p.parts.path(d.id), ["rev-parse", "HEAD"])).trim()).toBe(head);
  });

  it("puts each problem on its own line, starting with the step it's in", async () => {
    const s = await setup();
    const d = await s.p.parts.import(await repoWithoutProcess(), "main");
    const proc = fromScratch(d.id, [
      { ...base, id: "op10", label: "Op 10", title: "", kind: "manual", checklist: [] },
      { ...base, id: "op20", label: "Op 20", title: "Lower Z", kind: "adjust", changes: [{ target: "G54.Z", expr: "op30.thickness - 6", label: "G54.Z" }] },
      { ...base, id: "op30", label: "Op 30", title: "Measure", kind: "measure", features: [{ name: "thickness", where: "corners", nominal: 6, tolMinus: 0.02, tolPlus: 0.02, unit: "mm" }] },
    ]);
    await s.h({ type: "processSave", process: proc });
    const n = s.replies.find((m) => m.type === "notify");
    if (n?.type !== "notify") throw new Error("no notify");
    expect(n.body?.split("\n")).toEqual([
      "Step 1 (op10): The title is empty. Give the step a short name.",
      "Step 1 (op10): The checklist is empty. Add at least one item.",
    ]);
    // fix those; the reference to a later step is reported next
    s.replies.length = 0;
    await s.h({ type: "processSave", process: { ...proc, ops: proc.ops.map((o) => (o.kind === "manual" ? { ...o, title: "Clamp", checklist: ["Clamp"] } : o)) } });
    const n2 = s.replies.find((m) => m.type === "notify");
    if (n2?.type !== "notify") throw new Error("no notify");
    expect(n2.body).toBe('Step 2 (op20) "Lower Z": The change to G54.Z uses op30.thickness, but op30 is step 3, which comes later. A step can only use values from steps before it.');
  });
});
