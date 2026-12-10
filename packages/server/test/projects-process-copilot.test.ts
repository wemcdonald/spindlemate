/**
 * The copilot edits a saved process with Will: process_get / process_update patch the Part's
 * process and save it as a new version (process.yaml committed, same checks as the Steps editor).
 */
import { afterEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { createDemoPart } from "../src/projects/demo.js";
import { copilotProjectTools, ProjectViews } from "../src/projects/tools.js";
import type { ToolOutcome } from "../src/copilot/tools.js";
import { rig } from "./support/scripted.js";
import { FakeJobs, projectsRig } from "./support/projects.js";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c();
});

async function setup() {
  const r = rig();
  cleanups.push(r.cleanup);
  const pr = projectsRig({ store: r.store, plans: r.plans, jobs: new FakeJobs(r.library), library: r.library, machine: { connection: "connected", lastStatus: r.driver.lastStatus, homed: true } });
  cleanups.push(pr.cleanup);
  const p = pr.projects;
  const demo = await createDemoPart(p.parts);
  p.agents.open(demo.id);
  const tools = copilotProjectTools(p, new ProjectViews(p, async (w) => pr.wcs[w]));
  const call = (name: string, input: unknown): Promise<ToolOutcome> => tools.find((t) => t.name === name)!.call(input, { conversationId: "c1" });
  const ok = async (name: string, input: unknown): Promise<Record<string, unknown>> => {
    const r = await call(name, input);
    if (!r.ok) throw new Error(r.error);
    return r.result as Record<string, unknown>;
  };
  const git = (...args: string[]) => execFileSync("git", args, { cwd: p.parts.path(demo.id), encoding: "utf8" });
  return { p, demo, call, ok, git };
}

describe("copilot edits a saved process", () => {
  it("reads the process in full, then a patch saves a new version committed in the Part", async () => {
    const { p, demo, ok, git } = await setup();
    const got = await ok("process_get", {});
    const proc = got["process"] as { version: number; ops: { id: string; kind: string; checklist?: string[] }[] };
    const op20 = proc.ops.find((o) => o.id === "op20")!;
    expect(op20.kind).toBe("manual");
    const v0 = proc.version;
    const r = await ok("process_update", { steps: [{ id: "op20", set: { checklist: [...op20.checklist!, "Check the bar is grounded (probe continuity)"] } }] });
    expect(r).toMatchObject({ saved: true, version: v0 + 1, unchanged: false });
    expect(p.processes.forPart(demo.id)[0]?.version).toBe(v0 + 1);
    expect(git("show", "HEAD:process.yaml")).toMatch(/- Check the bar is grounded \(probe continuity\)/);
    expect(git("log", "-1", "--format=%s").trim()).toMatch(/^process: edit .* \(by the copilot\)$/);
  });

  it("adds, reorders and removes steps, and renames a setup", async () => {
    const { p, demo, ok } = await setup();
    await ok("process_update", {
      add: [{ after: "op20", op: { id: "op25", kind: "manual", title: "Wipe the chuck jaws", setupId: "setup2", checklist: ["Wipe the jaws"], requires: [], passIf: [] } }],
      setups: [{ id: "setup2", name: "Rotary chuck, dish toward tailstock" }],
    });
    let cur = p.processes.forPart(demo.id)[0]!;
    expect(cur.ops.map((o) => o.id).slice(0, 4)).toEqual(["op10", "op20", "op25", "op30"]);
    expect(cur.setups.find((s) => s.id === "setup2")?.name).toBe("Rotary chuck, dish toward tailstock");
    // a setup's clearance height
    await ok("process_update", { setups: [{ id: "setup2", clearanceZ: -3 }] });
    cur = p.processes.forPart(demo.id)[0]!;
    expect(cur.setups.find((s) => s.id === "setup2")).toMatchObject({ name: "Rotary chuck, dish toward tailstock", clearanceZ: -3 });
    // a step where Will sets the setup's origin
    await ok("process_update", { steps: [{ id: "op25", set: { setsOrigin: ["x", "y"] } }] });
    cur = p.processes.forPart(demo.id)[0]!;
    expect(cur.ops.find((o) => o.id === "op25")?.setsOrigin).toEqual(["x", "y"]);
    await ok("process_update", { steps: [{ id: "op25", remove: true }] });
    cur = p.processes.forPart(demo.id)[0]!;
    expect(cur.ops.some((o) => o.id === "op25")).toBe(false);
  });

  it("values the copilot adds must have human names; labels and stored values are saved in process.yaml", async () => {
    const { call, ok, git } = await setup();
    const probe = { id: "op45", kind: "probe", title: "Probe the crown", setupId: "setup2", routine: "probeZ", params: { maxDepth: 30 }, outputs: { crown_z: "topZ + 0" }, requires: [], passIf: [] };
    const unnamed = await call("process_update", { add: [{ after: "op40", op: probe }] });
    expect(unnamed).toMatchObject({ ok: false, error: expect.stringMatching(/^Not saved\. Step op45 \(Probe the crown\) has values without a name: crown_z\. Give each one a label/) });
    await ok("process_update", { add: [{ after: "op40", op: { ...probe, labels: { crown_z: "Crown height" } } }] });
    await ok("process_update", { steps: [{ id: "op50", set: { stores: { crown_x55: { label: "Crown height at X55, A0°", from: "G59.Z" } } } }] });
    const yaml = git("show", "HEAD:process.yaml");
    expect(yaml).toMatch(/labels:\n\s+crown_z: Crown height/);
    expect(yaml).toMatch(/stores:\n\s+crown_x55:\n\s+label: Crown height at X55, A0°\n\s+from: G59\.Z/);
    // a stored value needs a work origin and axis
    const bad = await call("process_update", { steps: [{ id: "op50", set: { stores: { x: { label: "X", from: "G59" } } } }] });
    expect(bad).toMatchObject({ ok: false, error: expect.stringMatching(/Not saved\..*G59\.Z/) });
  });

  it("refuses a change that wouldn't load, naming the step and the problem; nothing is committed", async () => {
    const { call, git } = await setup();
    const head = git("rev-parse", "HEAD").trim();
    const bad = await call("process_update", { steps: [{ id: "op50", set: { file: "gcode/nope.nc" } }] });
    expect(bad).toMatchObject({ ok: false, error: expect.stringMatching(/^Not saved\. .*gcode\/nope\.nc.*isn't in the Part/) });
    const missing = await call("process_update", { steps: [{ id: "op99", set: { title: "x" } }] });
    expect(missing).toMatchObject({ ok: false, error: expect.stringMatching(/no step op99.*op10, op20/) });
    const kind = await call("process_update", { steps: [{ id: "op20", set: { kind: "cut" } }] });
    expect(kind).toMatchObject({ ok: false, error: expect.stringMatching(/kind can't change/) });
    // a made-up routine fails now, not when the step runs
    const probe = { id: "op45", kind: "probe", title: "Centre-find", setupId: "setup2", routine: "probeBossCenter", params: { diameter: 32 } };
    const made = await call("process_update", { add: [{ after: "op40", op: probe }] });
    expect(made).toMatchObject({ ok: false, error: expect.stringMatching(/^Not saved\. .*"probeBossCenter" isn't a built-in probe routine\. Use one of: .*centerXY/) });
    const wrong = await call("process_update", { add: [{ after: "op40", op: { ...probe, routine: "centerXY" } }] });
    expect(wrong).toMatchObject({ ok: false, error: expect.stringMatching(/centerXY needs kind, x, y, topZ/) });
    expect(git("rev-parse", "HEAD").trim()).toBe(head);
  });
});
