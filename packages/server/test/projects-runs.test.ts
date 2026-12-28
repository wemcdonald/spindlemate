import { afterEach, describe, expect, it } from "vitest";
import type { HumanRequest, Offsets } from "@spindlemate/protocol";
import { Store } from "../src/store.js";
import { RunEngine } from "../src/projects/runs.js";
import { fmtNum } from "../src/projects/expr.js";
import { rig, until, type Rig } from "./support/scripted.js";
import { actAsHuman, FakeJobs, projectsRig, registerProbe, type ProjectsRig } from "./support/projects.js";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c();
});

const PROCESS = `
name: Unit part
setups:
  - { id: s1, name: Rotary, wcs: G55 }
ops:
  - { id: op10, title: Chuck the bar, kind: manual, setup: s1, checklist: [Chuck it, Install the probe] }
  - id: op20
    title: Chuck it straight
    kind: align
    setup: s1
    requires: [homed, { probe_registered: 3d }]
    measure: { routine: rotaryRunout, params: { x: -100, y: -100, maxDepth: 40 } }
    error: { magnitude: "0.5 * sqrt((h0 - h180)^2 + (h90 - h270)^2)", angleDeg: "deg(atan2(h90 - h270, h0 - h180))" }
    instruction: "Tap the {angle}° side by {magnitude} mm"
    passIf: ["magnitude <= 0.05"]
    maxRounds: 3
  - id: op30
    title: Probe the top
    kind: probe
    setup: s1
    requires: [homed, { probe_registered: 3d }]
    routine: probeZ
    params: { maxDepth: 40 }
    outputs: { top: "topZ + 0", axis: "topZ - 16" }
  - id: op40
    title: Measure the stem
    kind: measure
    setup: s1
    features: [{ name: stem_d, where: stem, nominal: 20.60, tol: 0.03 }]
  - id: op50
    title: Finish allowance
    kind: adjust
    setup: s1
    changes: [{ target: G55.Z, expr: "-(op40.stem_d - 20.60) / 2", label: finish allowance }]
  - { id: op60, title: Probe cable out?, kind: check, question: Is the probe cable unplugged?, method: camera }
  - id: op70
    title: Finish
    kind: cut
    setup: s1
    file: gcode/finish.nc
    requires: [idle, { tool: 2 }]
`;

interface T extends Rig, ProjectsRig {
  jobs: FakeJobs;
  machine: { connection: Rig["driver"]["connection"]; lastStatus: Rig["driver"]["lastStatus"]; homed: boolean | undefined };
  partId: string;
  processId: string;
}

async function setup(opts: { process?: string; store?: Store; readOffsets?: () => Promise<Offsets>; aiMarksSteps?: () => boolean; wcsZShift?: (w: string) => number | undefined } = {}): Promise<T> {
  const r = rig(opts.store ? { store: opts.store } : {});
  cleanups.push(r.cleanup);
  const jobs = new FakeJobs(r.library);
  const machine = {
    get connection() {
      return r.driver.connection;
    },
    get lastStatus() {
      return r.driver.lastStatus;
    },
    homed: true as boolean | undefined,
  };
  const pr = projectsRig({ store: r.store, plans: r.plans, jobs, library: r.library, machine, ...(opts.readOffsets ? { readOffsets: opts.readOffsets } : {}), ...(opts.aiMarksSteps ? { aiMarksSteps: opts.aiMarksSteps } : {}), ...(opts.wcsZShift ? { wcsZShift: opts.wcsZShift } : {}) });
  cleanups.push(pr.cleanup);
  const part = await pr.projects.parts.create("unit part");
  await pr.projects.parts.commitFiles(part.id, { "process.yaml": opts.process ?? PROCESS, "gcode/finish.nc": "( finish )\nG55\nG1 X1 F100\nM2\n" }, "test process");
  const processId = `${part.id}:main`;
  if (!pr.projects.processes.latest(processId)) throw new Error(`process not registered: ${pr.projects.parts.processError(part.id)}`);
  return { ...r, ...pr, jobs, machine, partId: part.id, processId };
}

const req = (t: T, runId: string): HumanRequest | undefined => t.projects.runs.requests().find((r) => r.runId === runId);

describe("RunEngine", () => {
  it("runs a piece through every op kind, with values flowing between ops", async () => {
    const t = await setup();
    const heights = [-40, -40.02, -40, -39.98]; // runout 0.01 + topZ for op30 uses default -50
    const orig = t.driver.command.bind(t.driver);
    t.driver.command = async (line, src) => {
      if (/G38/.test(line)) t.driver.probeZ = heights.shift() ?? -50;
      return orig(line, src);
    };
    const run = t.projects.runs.createRun({ processId: t.processId, quantity: 1, order: "piece_major", name: undefined });
    expect(run.status).toBe("draft");
    expect(run.pieces[0]!.ops.map((o) => o.status)).toEqual(Array(7).fill("pending"));
    await t.projects.runs.startRun(run.id);
    expect(req(t, run.id)).toEqual({ kind: "checklist", runId: run.id, piece: 1, opId: "op10", items: ["Chuck it", "Install the probe"] });
    await t.projects.runs.checklistDone(run.id, 1, "op10");

    // op20 align: blocked until the probe is registered and passes its signal check
    let r = req(t, run.id);
    expect(r?.kind).toBe("start_op");
    if (r?.kind !== "start_op") throw new Error();
    expect(r.blockedBy.join(" ")).toMatch(/3D probe is not the registered active tool/);
    await expect(t.projects.runs.startOp(run.id, 1, "op20", "ui")).rejects.toThrow(/Can't start Op 20/);
    registerProbe(t.ms, false);
    t.projects.runs.refresh();
    r = req(t, run.id);
    expect(r?.kind === "start_op" && r.blockedBy.join(" ")).toMatch(/signal check failed \(Probe dead or not set\)/);
    registerProbe(t.ms, true);
    t.projects.runs.refresh();
    expect(req(t, run.id)).toMatchObject({ kind: "start_op", blockedBy: [] });

    const log: string[] = [];
    const done = await actAsHuman(t.projects, t.plans, run.id, {
      log,
      measure: () => ({ stem_d: 20.62 }),
      beforeStart: (q) => {
        if (q.opId === "op70") t.ms.tool.tool = 2;
      },
    });
    expect(done.status, log.join("\n")).toBe("done");
    const trav = done.pieces[0]!;
    const rec = (id: string) => trav.ops.find((o) => o.opId === id)!;
    expect(trav.status).toBe("done");
    expect(rec("op20").rounds).toHaveLength(1);
    expect(rec("op20").values["magnitude"]).toBeCloseTo(0.5 * Math.sqrt(0 ** 2 + 0.04 ** 2), 6);
    expect(rec("op30").values).toMatchObject({ topZ: -50, top: -50, axis: -66 });
    expect(rec("op40").measurements[0]).toMatchObject({ feature: "stem_d", value: 20.62, ok: true });
    // adjust: -Δ/2 = -0.01 on G55.Z, via select G55 then G10 L20 P0 from the fresh work position
    expect(log.find((l) => l.startsWith("diff:"))).toBe(`diff:${JSON.stringify([{ target: "G55.Z", before: -56.265, after: -56.275 }])}`);
    const g10 = t.driver.sent.filter((l) => l.startsWith("G10"));
    expect(g10).toHaveLength(1);
    // The scripted machine sits at work Z -1 after the retract: new work Z = -1 − (−0.01), so the G55 zero moves 0.01 down.
    expect(g10[0]).toBe(`G10 L20 P0 Z${fmtNum(-1 + 0.01, 4)}`);
    expect(t.driver.sent).not.toContain("G10 L2 P0");
    expect(rec("op50").offsetChanges).toHaveLength(1);
    expect(rec("op50").values["G55_Z"]).toBeCloseTo(-0.01, 9);
    expect(rec("op60").values["ok"]).toBe(1);
    // cut: file from the part repo at the process commit, recorded with md5
    expect(t.jobs.ran).toEqual(["finish.nc"]);
    expect(rec("op70").ran).toMatchObject({ path: "gcode/finish.nc", md5: expect.stringMatching(/^[0-9a-f]{32}$/), commit: expect.stringMatching(/^[0-9a-f]{40}$/) });
    expect(rec("op70").gateResults.find((g) => g.label === "preflight")?.ok).toBe(true);
    // every op passed; durations recorded; select-WCS steps were added before machine ops
    expect(trav.ops.every((o) => o.status === "passed")).toBe(true);
    expect(Object.keys(done.opDurations).sort()).toEqual(["op10", "op20", "op30", "op40", "op50", "op60", "op70"]);
    expect(t.driver.sent.filter((l) => l === "G55").length).toBeGreaterThanOrEqual(4);
    // journal: tagged events
    const events = t.store.recent(500).filter((e) => e.type.startsWith("run.op."));
    expect(events.every((e) => (e.payload as { runId?: string }).runId === run.id)).toBe(true);
    expect(events.some((e) => e.type === "run.op.passed" && (e.payload as { opId: string }).opId === "op70")).toBe(true);
    expect(t.store.recent(500).some((e) => e.type === "offset.change")).toBe(true);
  });

  it("a plan that says which step it does marks that step done when it ends cleanly, and the run moves on", async () => {
    const t = await setup();
    const run = t.projects.runs.createRun({ processId: t.processId, quantity: 1, order: "piece_major", name: undefined });
    await t.projects.runs.startRun(run.id);
    expect(req(t, run.id)).toMatchObject({ kind: "checklist", opId: "op10" });
    // a copilot plan that did op10 (it didn't come from the run)
    const plan = await t.plans.submit({ title: "Chuck and check", summary: "s", steps: [{ description: "Absolute mode", gcode: ["G90"] }], forOp: { opId: "op10" } }, "copilot", { preApproved: true });
    expect(plan.forOp).toEqual({ opId: "op10" });
    await until(() => t.projects.runs.get(run.id)!.pieces[0]!.ops.find((o) => o.opId === "op10")!.status === "passed");
    const rec = t.projects.runs.get(run.id)!.pieces[0]!.ops.find((o) => o.opId === "op10")!;
    expect(rec.planIds).toEqual([plan.id]);
    expect(rec.note).toBe('Done by copilot plan "Chuck and check"');
    expect(t.projects.runs.get(run.id)!.cursor?.opId).toBe("op20");
    // the same plan seen again (a restart replays finished plans) changes nothing
    expect(t.projects.runs.resolveStep("op10")).toEqual({ runId: run.id, piece: 1 });
  });

  it("run_mark_op: the copilot says a step was done; Will confirms in the Now bar, or says no", async () => {
    const t = await setup();
    const run = t.projects.runs.createRun({ processId: t.processId, quantity: 1, order: "piece_major", name: undefined });
    await t.projects.runs.startRun(run.id);
    expect(() => t.projects.runs.requestMark("op99", "passed", "done by hand", "copilot")).toThrow(/No open run has a step op99/);
    t.projects.runs.requestMark("op10", "skipped", "Bar was already chucked", "copilot");
    expect(t.projects.runs.requests()).toContainEqual({ kind: "mark_op", runId: run.id, piece: 1, opId: "op10", title: "Op 10 Chuck the bar", status: "skipped", reason: "Bar was already chucked" });
    await t.projects.runs.answerMark(run.id, 1, "op10", false);
    expect(t.projects.runs.requests().some((r) => r.kind === "mark_op")).toBe(false);
    expect(t.projects.runs.get(run.id)!.pieces[0]!.ops[0]!.status).not.toBe("skipped");
    t.projects.runs.requestMark("op10", "skipped", "Bar was already chucked", "copilot");
    await t.projects.runs.answerMark(run.id, 1, "op10", true);
    const rec = t.projects.runs.get(run.id)!.pieces[0]!.ops[0]!;
    expect(rec).toMatchObject({ status: "skipped", note: "Bar was already chucked" });
    expect(t.projects.runs.get(run.id)!.cursor?.opId).toBe("op20");
    expect(() => t.projects.runs.requestMark("op10", "passed", "again", "copilot")).toThrow(/already skipped/);
  });

  it("Will marks a step done or skipped by hand; an agent asks unless Settings lets it mark", async () => {
    let direct = false;
    const t = await setup({ aiMarksSteps: () => direct });
    const run = t.projects.runs.createRun({ processId: t.processId, quantity: 1, order: "piece_major", name: undefined });
    await t.projects.runs.startRun(run.id);
    const rec = (id: string) => t.projects.runs.get(run.id)!.pieces[0]!.ops.find((o) => o.opId === id)!;
    expect(await t.projects.runs.mark("op10", "passed", "", "ui", { runId: run.id, piece: 1 })).toMatchObject({ marked: true });
    expect(rec("op10")).toMatchObject({ status: "passed", note: "Marked done by Will" });
    expect(t.projects.runs.get(run.id)!.cursor?.opId).toBe("op20");
    // an agent: asks first by default
    expect(await t.projects.runs.mark("op20", "skipped", "Already probed by hand", "mcp")).toMatchObject({ marked: false });
    expect(t.projects.runs.requests()).toContainEqual(expect.objectContaining({ kind: "mark_op", opId: "op20", status: "skipped" }));
    expect(rec("op20").status).not.toBe("skipped");
    // with the setting on, it marks
    direct = true;
    expect(await t.projects.runs.mark("op20", "skipped", "Already probed by hand", "copilot")).toMatchObject({ marked: true });
    expect(rec("op20")).toMatchObject({ status: "skipped", note: "Already probed by hand" });
    expect(t.projects.runs.requests().some((r) => r.kind === "mark_op" && r.opId === "op20")).toBe(false);
    await expect(t.projects.runs.mark("op10", "passed", "again", "ui")).rejects.toThrow(/already passed/);
  });

  it("a cut whose file lowers Z onto the tool setter warns at Start, for Will to acknowledge", async () => {
    const t = await setup();
    await t.projects.parts.commitFiles(t.partId, { "gcode/finish.nc": "( finish )\nG55\nM6 T1\nG0 Z5\nG0 X1 Y1\nG1 Z-1 F100\nM2\n" }, "plunging entry");
    const run = t.projects.runs.createRun({ processId: t.processId, quantity: 1, order: "piece_major", name: undefined });
    await t.projects.runs.startRun(run.id);
    const proc = t.projects.processes.latest(t.processId)!;
    const cut = proc.ops.find((o) => o.kind === "cut")!;
    for (const o of proc.ops.slice(0, proc.ops.indexOf(cut))) await t.projects.runs.mark(o.id, "skipped", "", "ui", { runId: run.id, piece: 1 });
    await until(() => t.projects.runs.get(run.id)!.cursor?.opId === cut.id && t.projects.runs.get(run.id)!.pieces[0]!.ops.find((o) => o.opId === cut.id)!.gateResults.some((g) => g.label === "preflight"));
    const check = await t.projects.runs.checkOp(run.id, 1, cut.id);
    expect(check.warnings.join(" ")).toMatch(/Line 4 \(G0 Z5\) lowers Z right after a tool change/);
    await expect(t.projects.runs.startOp(run.id, 1, cut.id, "ui")).rejects.toThrow(/Check first: .*tool setter/);
  });

  it("a cut whose work origin's Z zero predates a tool-setter reference move warns at Start", async () => {
    const t = await setup({ wcsZShift: (w) => (w === "G55" ? 12.385 : 0) });
    const run = t.projects.runs.createRun({ processId: t.processId, quantity: 1, order: "piece_major", name: undefined });
    await t.projects.runs.startRun(run.id);
    const proc = t.projects.processes.latest(t.processId)!;
    const cut = proc.ops.find((o) => o.kind === "cut")!;
    for (const o of proc.ops.slice(0, proc.ops.indexOf(cut))) await t.projects.runs.mark(o.id, "skipped", "", "ui", { runId: run.id, piece: 1 });
    await until(() => t.projects.runs.get(run.id)!.cursor?.opId === cut.id);
    let check = await t.projects.runs.checkOp(run.id, 1, cut.id);
    for (let i = 0; i < 100 && !check.warnings.some((w) => /tool setter's reference/.test(w)); i++) {
      await new Promise((r) => setTimeout(r, 20));
      check = await t.projects.runs.checkOp(run.id, 1, cut.id);
    }
    expect(check.warnings).toContain("Work origin 2 (G55)'s Z zero was set before the tool setter's reference moved 12.385 mm (a Z zero set later with another tool in, such as the laser). Tools measured since go 12.385 mm deeper than that zero meant. Set its Z zero again first.");
  });

  it("align loop: instructs with angle + trend until the gate passes", async () => {
    const t = await setup();
    // round 1: e = 0.5*sqrt(0.4^2 + 0) = 0.2 (high side at 180°); round 2: e = 0.03
    const heights = [-40.2, -40, -39.8, -40, -40.03, -40, -39.97, -40];
    const orig = t.driver.command.bind(t.driver);
    t.driver.command = async (line, src) => {
      if (/G38/.test(line)) t.driver.probeZ = heights.shift() ?? -40;
      return orig(line, src);
    };
    registerProbe(t.ms);
    const run = t.projects.runs.createRun({ processId: t.processId, quantity: 1, order: "piece_major", name: "align" });
    await t.projects.runs.startRun(run.id);
    await t.projects.runs.checklistDone(run.id, 1, "op10");
    await t.projects.runs.startOp(run.id, 1, "op20", "ui");
    const seen: Extract<HumanRequest, { kind: "align" }>[] = [];
    await until(() => {
      for (const p of t.plans.pending()) if (p.status === "paused" && p.pause?.kind === "confirm") t.plans.continue(p.id);
      const r = req(t, run.id);
      if (r?.kind === "align") seen.push(r);
      return r?.kind === "align";
    }, 15_000);
    const a = seen.at(-1)!;
    expect(a.round).toBe(1);
    expect(a.magnitude).toBeCloseTo(0.2, 6);
    expect(a.angleDeg).toBeCloseTo(180, 6);
    expect(a.instruction).toBe("Tap the 180° side by 0.2 mm");
    expect(a.trend).toHaveLength(1);
    await t.projects.runs.alignContinue(run.id, 1, "op20");
    await until(() => {
      for (const p of t.plans.pending()) if (p.status === "paused" && p.pause?.kind === "confirm") t.plans.continue(p.id);
      return t.projects.runs.get(run.id)!.pieces[0]!.ops[1]!.status === "passed";
    }, 15_000);
    const rec = t.projects.runs.get(run.id)!.pieces[0]!.ops[1]!;
    expect(rec.rounds.map((x) => Number(x.magnitude.toFixed(3)))).toEqual([0.2, 0.03]);
    expect(rec.gateResults.find((g) => g.label === "magnitude <= 0.05")?.ok).toBe(true);
    expect(t.projects.runs.get(run.id)!.cursor?.opId).toBe("op30");
  });

  it("gate failures ask for retry / override / scrap", async () => {
    const t = await setup();
    const run = t.projects.runs.createRun({ processId: t.processId, quantity: 3, order: "piece_major", name: undefined });
    await t.projects.runs.startRun(run.id);
    const notes: [string, string | undefined][] = [];
    const resolved: string[] = [];
    t.projects.runs.on("notify", (_l, title, _b, topic) => notes.push([title, topic]));
    t.projects.runs.on("resolved", (topic) => resolved.push(topic));
    // skip to the measure op on piece 1 by overriding the machine ops
    await t.projects.runs.checklistDone(run.id, 1, "op10");
    await expect(t.projects.runs.override(run.id, 1, "op20", "  ")).rejects.toThrow(/reason/);
    await t.projects.runs.override(run.id, 1, "op20", "Indicated by hand: 0.02");
    await t.projects.runs.override(run.id, 1, "op30", "Probed by hand");
    await t.projects.runs.measure(run.id, 1, "op40", { stem_d: 20.66 });
    const r = req(t, run.id);
    expect(r).toMatchObject({ kind: "gate_failed", opId: "op40" });
    expect(r?.kind === "gate_failed" && r.failures[0]).toMatch(/stem_d 20.6 -0.03\/\+0.03: measured 20.66 \(\+0.06\)/);
    // the failure's toast carries the run's topic, and retrying the step takes it down
    expect(notes.at(-1)).toEqual([expect.stringMatching(/failed on piece 1/), `run:${run.id}`]);
    expect(resolved).toEqual([]);
    await t.projects.runs.retry(run.id, 1, "op40");
    expect(req(t, run.id)?.kind).toBe("measure");
    expect(resolved).toEqual([`run:${run.id}`]);
    await t.projects.runs.measure(run.id, 1, "op40", { stem_d: 20.66 });
    await t.projects.runs.scrapPiece(run.id, 1, "stem oversize, no material to re-finish? (test)");
    const after = t.projects.runs.get(run.id)!;
    expect(after.pieces[0]!.status).toBe("scrapped");
    expect(after.pieces[0]!.ops.at(-1)!.status).toBe("skipped");
    expect(after.cursor).toEqual({ piece: 2, opId: "op10" });
    expect(after.pieces[0]!.ops.find((o) => o.opId === "op20")).toMatchObject({ status: "overridden", note: "Overridden: Indicated by hand: 0.02" });
  });

  it("never lets an AI start a cut, and checks the tool", async () => {
    const t = await setup({ process: "name: Cut only\nops:\n  - { id: op10, title: Cut, kind: cut, file: gcode/finish.nc, requires: [idle, { tool: 2 }] }\n" });
    const run = t.projects.runs.createRun({ processId: t.processId, quantity: 1, order: "piece_major", name: undefined });
    await t.projects.runs.startRun(run.id);
    await t.projects.runs.idle(run.id);
    const r = req(t, run.id);
    // the tool in the spindle is something to check, not a block: Start asks Will to confirm it
    expect(r?.kind === "start_op" && r.blockedBy).toEqual([]);
    expect(r?.kind === "start_op" && r.warnings).toEqual(["Needs T2; the active tool is T1."]);
    await expect(t.projects.runs.startOp(run.id, 1, "op10", "copilot")).rejects.toThrow(/Only a person starts a cut/);
    await expect(t.projects.runs.startOp(run.id, 1, "op10", "mcp")).rejects.toThrow(/Only a person starts a cut/);
    await expect(t.projects.runs.startOp(run.id, 1, "op10", "ui")).rejects.toThrow(/^Check first: Needs T2; the active tool is T1\./);
    t.ms.tool.tool = 2;
    t.jobs.failNext = "Alarm during job (code 10)";
    await t.projects.runs.startOp(run.id, 1, "op10", "ui");
    await until(() => req(t, run.id)?.kind === "gate_failed");
    expect(req(t, run.id)).toMatchObject({ kind: "gate_failed", failures: ["job: Job failed: Alarm during job (code 10)"] });
    await t.projects.runs.retry(run.id, 1, "op10");
    await t.projects.runs.idle(run.id);
    await t.projects.runs.startOp(run.id, 1, "op10", "ui");
    await until(() => t.projects.runs.get(run.id)!.status === "done");
    expect(t.jobs.ran).toEqual(["finish.nc", "finish.nc"]);
    expect(t.library.list()).toHaveLength(1); // same md5 + name: reused, not re-added
  });

  it("a cut's stored values are read back from the work origins when its file ends, with their names", async () => {
    const proc = [
      "name: Probe file",
      "ops:",
      "  - id: op10",
      "    title: Chucking check",
      "    kind: cut",
      "    file: gcode/finish.nc",
      "    stores:",
      '      crown_x55: { label: "Crown height at X55, A0°", from: "g59.z" }',
      '      face_x: { label: "Free face X", from: "G55.X" }',
      '      crown_a90: { label: "Crown height at X55, A90°", from: "G59.1.z" }',
      "",
    ].join("\n");
    let reads = 0;
    const t = await setup({
      process: proc,
      readOffsets: async () => {
        reads++;
        return { wcs: { G55: { x: -12.004, y: 0, z: 14.211, a: 0, b: 0 }, G59: { x: 0, y: 0, z: 14.236, a: 0, b: 0 }, "G59.1": { x: 0, y: 0, z: 14.252, a: 0, b: 0 } } };
      },
    });
    const op = t.projects.processes.latest(t.processId)!.ops[0]!;
    expect(op.kind === "cut" && op.stores).toEqual({ crown_x55: { label: "Crown height at X55, A0°", from: "G59.Z" }, face_x: { label: "Free face X", from: "G55.X" }, crown_a90: { label: "Crown height at X55, A90°", from: "G59.1.Z" } });
    const run = t.projects.runs.createRun({ processId: t.processId, quantity: 1, order: "piece_major", name: undefined });
    await t.projects.runs.startRun(run.id);
    await t.projects.runs.idle(run.id);
    await t.projects.runs.startOp(run.id, 1, "op10", "ui");
    await until(() => t.projects.runs.get(run.id)!.status === "done");
    expect(reads).toBe(1);
    expect(t.projects.runs.get(run.id)!.pieces[0]!.ops[0]!.values).toEqual({ crown_x55: 14.236, face_x: -12.004, crown_a90: 14.252 });
  });

  const TWO_SETUPS = [
    "name: Two setups",
    "setups:",
    "  - { id: s1, name: Vise, wcs: G54 }",
    "  - { id: s2, name: Rotary, wcs: G55 }",
    "ops:",
    "  - { id: op10, title: Clamp, kind: manual, setup: s1, checklist: [a] }",
    "  - { id: op20, title: Measure the dish, kind: measure, setup: s1, features: [{ name: dish_d, nominal: 30, tol: 0.5 }] }",
    "  - { id: op30, title: Chuck, kind: manual, setup: s2, checklist: [b] }",
    '  - { id: op40, title: Check the dish, kind: measure, setup: s2, features: [{ name: stem_d, nominal: 20, tol: 1 }], passIf: ["op20.dish_d > 29"] }',
    "",
  ].join("\n");

  /** Answer whatever the cursor asks (checklist / measurement), returning "piece:op". */
  const answer = async (t: T, runId: string): Promise<string> => {
    const c = t.projects.runs.get(runId)!.cursor!;
    const op = t.projects.processes.latest(t.processId)!.ops.find((o) => o.id === c.opId)!;
    if (op.kind === "manual") await t.projects.runs.checklistDone(runId, c.piece, c.opId);
    else if (op.kind === "measure") await t.projects.runs.measure(runId, c.piece, c.opId, Object.fromEntries(op.features.map((f) => [f.name, f.nominal])));
    return `${c.piece}:${c.opId}`;
  };

  it("setup by setup: every piece through Setup 1's steps, then every piece through Setup 2", async () => {
    const t = await setup({ process: TWO_SETUPS });
    const run = t.projects.runs.createRun({ processId: t.processId, quantity: 2, order: "setup_major", name: undefined });
    await t.projects.runs.startRun(run.id);
    const order: string[] = [];
    for (let i = 0; i < 8; i++) order.push(await answer(t, run.id));
    expect(order).toEqual(["1:op10", "1:op20", "2:op10", "2:op20", "1:op30", "1:op40", "2:op30", "2:op40"]);
    expect(t.projects.runs.get(run.id)!.status).toBe("done");
  });

  it("any step can be chosen: warnings first, then the run goes back to its order", async () => {
    const t = await setup({ process: TWO_SETUPS });
    const run = t.projects.runs.createRun({ processId: t.processId, quantity: 2, order: "piece_major", name: undefined });
    await t.projects.runs.startRun(run.id);
    expect(t.projects.runs.get(run.id)!.cursor).toEqual({ piece: 1, opId: "op10" });
    const chk = await t.projects.runs.checkOp(run.id, 2, "op30");
    expect(chk.blockedBy).toEqual([]);
    expect(chk.warnings).toEqual([
      "It isn't the run's next step (that's piece 1 · Op 10 (Clamp)). The run goes back to its order after this.",
      "Earlier steps on piece 2 aren't done: Op 10 (Clamp), Op 20 (Measure the dish).",
    ]);
    await expect(t.projects.runs.gotoOp(run.id, 2, "op30", "ui")).rejects.toThrow(/^Check first: It isn't the run's next step/);
    await expect(t.projects.runs.gotoOp(run.id, 2, "op30", "copilot", { acknowledge: true })).rejects.toThrow(/Will needs to confirm/);
    await t.projects.runs.gotoOp(run.id, 2, "op30", "ui", { acknowledge: true });
    let r = t.projects.runs.get(run.id)!;
    expect(r.cursor).toEqual({ piece: 2, opId: "op30" });
    expect(r.pieces[0]!.ops.find((o) => o.opId === "op10")!.status).toBe("pending"); // left untouched
    expect(t.projects.runs.requests().find((q) => q.runId === run.id)).toMatchObject({ kind: "checklist", piece: 2, opId: "op30" });
    await t.projects.runs.checklistDone(run.id, 2, "op30");
    r = t.projects.runs.get(run.id)!;
    expect(r.cursor).toEqual({ piece: 1, opId: "op10" }); // back to the order
    // a finished step can run again: it starts over
    expect((await t.projects.runs.checkOp(run.id, 2, "op30")).warnings).toEqual(expect.arrayContaining([expect.stringMatching(/^It's already passed on piece 2 at \d\d:\d\d\. Running it again replaces its results\.$/)]));
    await t.projects.runs.gotoOp(run.id, 2, "op30", "ui", { acknowledge: true });
    expect(t.projects.runs.get(run.id)!.pieces[1]!.ops.find((o) => o.opId === "op30")!.status).toBe("awaiting_human");
  });

  it("Run setup: the suggested next steps stay in that setup until every piece has done it", async () => {
    const t = await setup({ process: TWO_SETUPS });
    const run = t.projects.runs.createRun({ processId: t.processId, quantity: 2, order: "piece_major", name: undefined });
    await t.projects.runs.startRun(run.id);
    await t.projects.runs.setFocus(run.id, { setupId: "s1", pieces: undefined });
    const order: string[] = [];
    for (let i = 0; i < 5; i++) order.push(await answer(t, run.id));
    // piece major inside the focus (1:op10, 1:op20, 2:op10, 2:op20), then the normal order resumes
    expect(order).toEqual(["1:op10", "1:op20", "2:op10", "2:op20", "1:op30"]);
    expect(t.projects.runs.get(run.id)!.focus).toBeUndefined();
  });

  it("a short run of one step reuses the last values recorded, and says where they came from", async () => {
    const t = await setup({ process: TWO_SETUPS });
    const full = t.projects.runs.createRun({ processId: t.processId, quantity: 1, order: "piece_major", name: "first" });
    await t.projects.runs.startRun(full.id);
    await answer(t, full.id); // op10
    await t.projects.runs.measure(full.id, 1, "op20", { dish_d: 29.8 });
    await t.projects.runs.abortRun(full.id);
    const short = t.projects.runs.createRun({ processId: t.processId, quantity: 1, order: "piece_major", name: undefined, scope: ["op40"] });
    expect(short.name).toBe("Two setups: Op 40 Check the dish");
    expect(short.pieces[0]!.ops.map((o) => o.opId)).toEqual(["op40"]);
    await t.projects.runs.startRun(short.id);
    const chk = await t.projects.runs.checkOp(short.id, 1, "op40");
    expect(chk.warnings).toEqual([expect.stringMatching(/^It uses Dish d from Op 20 \(Measure the dish\), which piece 1 doesn't have: it reuses 29\.8 from piece 1 of "first" at \d\d:\d\d\. That's only right if nothing has moved since\.$/)]);
    const rec = await t.projects.runs.measure(short.id, 1, "op40", { stem_d: 20 });
    expect(rec.status).toBe("passed"); // passIf op20.dish_d > 29 used the reused 29.8
    expect(t.projects.runs.get(short.id)!.status).toBe("done");
    // a whole setup gets the setup's name
    const s2 = t.projects.runs.createRun({ processId: t.processId, quantity: 2, order: "setup_major", name: undefined, scope: ["op30", "op40"] });
    expect(s2.name).toBe("Two setups: Rotary");
  });

  it("op-major order sends every piece through an op before the next op", async () => {
    const t = await setup({ process: "name: Two manual\nops:\n  - { id: op10, title: A, kind: manual, checklist: [a] }\n  - { id: op20, title: B, kind: manual, checklist: [b] }\n" });
    const run = t.projects.runs.createRun({ processId: t.processId, quantity: 3, order: "op_major", name: undefined });
    await t.projects.runs.startRun(run.id);
    const order: string[] = [];
    for (let i = 0; i < 6; i++) {
      const c = t.projects.runs.get(run.id)!.cursor!;
      order.push(`${c.piece}:${c.opId}`);
      await t.projects.runs.checklistDone(run.id, c.piece, c.opId);
    }
    expect(order).toEqual(["1:op10", "2:op10", "3:op10", "1:op20", "2:op20", "3:op20"]);
    expect(t.projects.runs.get(run.id)!.status).toBe("done");
    expect(t.projects.runs.eta(t.projects.runs.get(run.id)!)).toBe(0);
  });

  it("persists runs; an op running when the server died comes back failed", async () => {
    const store = new Store(":memory:");
    cleanups.push(() => store.close());
    const t = await setup({ store, process: "name: Cut only\nops:\n  - { id: op10, title: Cut, kind: cut, file: gcode/finish.nc }\n  - { id: op20, title: B, kind: manual, checklist: [b] }\n" });
    const run = t.projects.runs.createRun({ processId: t.processId, quantity: 2, order: "piece_major", name: "persist" });
    await t.projects.runs.startRun(run.id);
    await t.projects.runs.idle(run.id);
    // Simulate a crash mid-cut: mark running in the DB directly.
    const live = t.projects.runs.get(run.id)!;
    live.pieces[0]!.ops[0]!.status = "running";
    store.db.prepare("UPDATE runs SET json = ? WHERE id = ?").run(JSON.stringify(live), run.id);
    const again = new RunEngine({
      store,
      processes: t.projects.processes,
      parts: t.projects.parts,
      plans: t.plans,
      jobs: t.jobs,
      library: t.library,
      machine: t.machine,
      machineState: () => t.ms,
      readWcs: async () => undefined,
    });
    const back = again.get(run.id)!;
    expect(back.pieces[0]!.ops[0]!.status).toBe("failed");
    expect(back.pieces[0]!.ops[0]!.note).toMatch(/server restarted/i);
    expect(again.requests()[0]).toMatchObject({ kind: "gate_failed", opId: "op10" });
  });

  it("a cut playing when the server restarts keeps its step running; the job ending decides it", async () => {
    const store = new Store(":memory:");
    cleanups.push(() => store.close());
    const t = await setup({ store, process: "name: Cut only\nops:\n  - { id: op10, title: Cut, kind: cut, file: gcode/finish.nc }\n  - { id: op20, title: B, kind: manual, checklist: [b] }\n" });
    const run = t.projects.runs.createRun({ processId: t.processId, quantity: 2, order: "piece_major", name: "persist" });
    await t.projects.runs.startRun(run.id);
    await t.projects.runs.idle(run.id);
    // As if the server died mid-cut: the step is running and the engine was watching the job.
    const crash = () => {
      const live = JSON.parse(JSON.stringify(t.projects.runs.get(run.id))) as typeof run;
      live.pieces[0]!.ops[0]!.status = "running";
      store.db.prepare("UPDATE runs SET json = ? WHERE id = ?").run(JSON.stringify(live), run.id);
      store.setState("runs.inflight", { planWatch: [], jobWatch: { runId: run.id, piece: 1, opId: "op10", started: true }, adjusts: [], adhoc: [], startedBy: [] });
    };
    const engine = () =>
      new RunEngine({ store, processes: t.projects.processes, parts: t.projects.parts, plans: t.plans, jobs: t.jobs, library: t.library, machine: t.machine, machineState: () => t.ms, readWcs: async () => undefined });
    crash();
    const a = engine();
    expect(a.get(run.id)!.pieces[0]!.ops[0]!.status).toBe("running");
    t.jobs.state = { ...t.jobs.state, phase: "running", path: "/sd/gcodes/finish.nc" };
    t.jobs.emit("job", t.jobs.state); // adopted: the machine is still playing it
    expect(a.get(run.id)!.pieces[0]!.ops[0]!.status).toBe("running");
    t.jobs.state = { ...t.jobs.state, phase: "done" };
    t.jobs.emit("job", t.jobs.state);
    await until(() => a.get(run.id)!.pieces[0]!.ops[0]!.status === "passed");

    // Ended while the server was down: it can't know how, so Will decides.
    crash();
    const b = engine();
    t.jobs.state = { ...t.jobs.state, phase: "idle", message: "finish.nc ended while the server was restarting, so it couldn't see how" };
    t.jobs.emit("job", t.jobs.state);
    await until(() => b.get(run.id)!.pieces[0]!.ops[0]!.status === "failed");
    expect(b.get(run.id)!.pieces[0]!.ops[0]!.note).toMatch(/^restart: The cut ended while the server was restarting, so the server didn't see how it went\. Check the part, then override this step if it's good, or run it again\.$/);
  });

  it("a probe step waiting on its plan when the server restarts finishes when that plan does", async () => {
    const store = new Store(":memory:");
    cleanups.push(() => store.close());
    const t = await setup({ store, process: "name: Probe only\nops:\n  - { id: op10, title: Probe the top, kind: probe, routine: probeZ, params: { maxDepth: 40 }, outputs: { top: \"topZ + 0\" } }\n" });
    const run = t.projects.runs.createRun({ processId: t.processId, quantity: 1, order: "piece_major", name: "probe" });
    await t.projects.runs.startRun(run.id);
    t.driver.probeZ = -42;
    await t.projects.runs.startOp(run.id, 1, "op10", "ui");
    await until(() => t.plans.pending().some((p) => p.status === "paused" && p.pause?.kind === "confirm"));
    const planId = t.projects.runs.get(run.id)!.pieces[0]!.ops[0]!.planIds[0]!;
    // Restart: a new plan service and engine over the same database.
    const r2 = rig({ store });
    cleanups.push(r2.cleanup);
    r2.driver.probeZ = -42;
    const back = r2.plans.get(planId)!;
    expect(back.status).toBe("paused");
    const e2 = new RunEngine({ store, processes: t.projects.processes, parts: t.projects.parts, plans: r2.plans, jobs: t.jobs, library: t.library, machine: t.machine, machineState: () => t.ms, readWcs: async () => undefined });
    expect(e2.get(run.id)!.pieces[0]!.ops[0]!.status).toBe("running");
    await until(() => {
      for (const p of r2.plans.pending()) if (p.status === "paused") r2.plans.continue(p.id);
      return e2.get(run.id)!.pieces[0]!.ops[0]!.status === "passed";
    });
    expect(e2.get(run.id)!.pieces[0]!.ops[0]!.values["top"]).toBe(-42);
  });

  it("an AI-proposed adjustment waits for approval, then writes G10 L20 P0", async () => {
    const t = await setup({ process: "name: M\nsetups: [{ id: s1, wcs: G55 }]\nops:\n  - { id: op10, title: A, kind: manual, setup: s1, checklist: [a] }\n" });
    const run = t.projects.runs.createRun({ processId: t.processId, quantity: 1, order: "piece_major", name: undefined });
    await t.projects.runs.startRun(run.id);
    const r = await t.projects.runs.proposeAdjustment(run.id, [{ target: "wcs.Z", delta: -0.065, label: "T2 bias" }], "T2 finished 0.13 under on piece 1", "copilot");
    expect(r).toEqual({ diff: [{ target: "G55.Z", before: -56.265, after: -56.33 }], replaced: false });
    expect(t.projects.runs.requests().map((x) => x.kind).sort()).toEqual(["approve_adjust", "checklist"]);
    expect(t.driver.sent.some((l) => l.startsWith("G10"))).toBe(false);
    await t.projects.runs.approveAdjust(run.id, 1, "op10");
    await until(() => {
      for (const p of t.plans.pending()) if (p.status === "paused" && p.pause?.kind === "confirm") t.plans.continue(p.id);
      return t.projects.runs.requests().length === 1;
    }).catch((e: unknown) => {
      throw new Error(`${String(e)} ${JSON.stringify(t.projects.runs.requests())} ${JSON.stringify(t.plans.list(5).map((p) => [p.title, p.status, p.message]))}`);
    });
    expect(t.driver.sent.filter((l) => l.startsWith("G10"))).toEqual([expect.stringMatching(/^G10 L20 P0 Z/)]);
    expect(t.projects.runs.get(run.id)!.pieces[0]!.ops[0]!.values["G55_Z"]).toBeCloseTo(-0.065, 9);
    await expect(t.projects.runs.proposeAdjustment(run.id, [{ target: "G54.Z", delta: 80, label: "silly" }], "x", "copilot")).rejects.toThrow(/implausibly large/);
  });

  it("an open run follows a new process version, resetting the remaining ops only", async () => {
    const t = await setup({ process: "name: V\nops:\n  - { id: op10, title: A, kind: manual, checklist: [a] }\n  - { id: op20, title: B, kind: manual, checklist: [b] }\n" });
    const run = t.projects.runs.createRun({ processId: t.processId, quantity: 2, order: "piece_major", name: undefined });
    await t.projects.runs.startRun(run.id);
    await t.projects.runs.checklistDone(run.id, 1, "op10");
    const v1 = run.processVersion;
    await t.projects.parts.commitFiles(t.partId, { "process.yaml": "name: V\nops:\n  - { id: op10, title: A, kind: manual, checklist: [a] }\n  - { id: op15, title: New, kind: manual, checklist: [n] }\n  - { id: op20, title: B, kind: manual, checklist: [b2] }\n" }, "v2");
    expect(t.projects.processes.latest(t.processId)?.version).toBe(v1 + 1);
    // the open run follows the new version by itself
    await t.projects.runs.idle(run.id);
    const after = t.projects.runs.get(run.id)!;
    expect(after.processVersion).toBe(v1 + 1);
    expect(after.followed).toMatchObject({ from: v1 });
    expect(after.pieces[0]!.ops.map((o) => `${o.opId}:${o.status}`)).toEqual(["op10:passed", "op15:awaiting_human", "op20:pending"]);
    expect(after.cursor).toEqual({ piece: 1, opId: "op15" });
  });

  it("a scoped (short) run that follows a new version keeps only its own steps", async () => {
    const yaml = (extra: string) => `name: V\nops:\n  - { id: op10, title: A, kind: manual, checklist: [a] }\n  - { id: op20, title: B, kind: manual, checklist: [b${extra}] }\n  - { id: op30, title: C, kind: manual, checklist: [c] }\n`;
    const t = await setup({ process: yaml("") });
    const run = t.projects.runs.createRun({ processId: t.processId, quantity: 1, order: "piece_major", name: undefined, scope: ["op20"] });
    await t.projects.runs.startRun(run.id);
    const v1 = run.processVersion;
    await t.projects.parts.commitFiles(t.partId, { "process.yaml": yaml(", b2") }, "v2");
    await t.projects.runs.idle(run.id);
    const after = t.projects.runs.get(run.id)!;
    expect(after.processVersion).toBe(v1 + 1);
    expect(after.pieces[0]!.ops.map((o) => o.opId)).toEqual(["op20"]);
  });

  it("Start here: the earlier steps are marked done in one go, and the run moves to the step", async () => {
    const t = await setup();
    const run = t.projects.runs.createRun({ processId: t.processId, quantity: 1, order: "piece_major", name: undefined });
    // an agent can't, unless Settings lets agents mark steps
    await expect(t.projects.runs.startFrom(run.id, 1, "op40", "passed", "copilot")).rejects.toThrow(/Start here/);
    const r = await t.projects.runs.startFrom(run.id, 1, "op40", "passed", "ui");
    expect(r.marked).toEqual(["Op 10 Chuck the bar", "Op 20 Chuck it straight", "Op 30 Probe the top"]);
    const got = t.projects.runs.get(run.id)!;
    expect(got.status).toBe("active");
    expect(got.cursor).toEqual({ piece: 1, opId: "op40" });
    expect(got.pieces[0]!.ops.map((o) => `${o.opId}:${o.status}`).slice(0, 4)).toEqual(["op10:passed", "op20:passed", "op30:passed", "op40:awaiting_human"]);
    expect(got.pieces[0]!.ops[0]!.note).toMatch(/Done before the run started at Op 40/);
    expect(req(t, run.id)).toMatchObject({ kind: "measure", opId: "op40" });
    // skipping instead, further on: only the unfinished ones change
    await t.projects.runs.startFrom(run.id, 1, "op60", "skipped", "ui");
    const again = t.projects.runs.get(run.id)!.pieces[0]!.ops;
    expect(again.map((o) => `${o.opId}:${o.status}`).slice(0, 6)).toEqual(["op10:passed", "op20:passed", "op30:passed", "op40:skipped", "op50:skipped", "op60:awaiting_human"]);
  });

  it("Mark done by hand records the step without checking its gates (nothing measured it)", async () => {
    const t = await setup();
    const run = t.projects.runs.createRun({ processId: t.processId, quantity: 1, order: "piece_major", name: undefined });
    await t.projects.runs.startRun(run.id);
    await t.projects.runs.checklistDone(run.id, 1, "op10");
    // op20 has passIf "magnitude <= 0.05": a hand mark has no magnitude, and must not fail on it
    await t.projects.runs.mark("op20", "passed", "Dialled in by hand", "ui", { runId: run.id, piece: 1 });
    const got = t.projects.runs.get(run.id)!;
    expect(got.pieces[0]!.ops.find((o) => o.opId === "op20")).toMatchObject({ status: "passed", note: "Dialled in by hand" });
    expect(got.cursor?.opId).toBe("op30");
  });

  it("marking a later step done while the run waits on another puts the waiting step back to pending", async () => {
    const t = await setup({ process: "name: V\nops:\n  - { id: op10, title: A, kind: manual, checklist: [a] }\n  - { id: op20, title: B, kind: manual, checklist: [b] }\n" });
    const run = t.projects.runs.createRun({ processId: t.processId, quantity: 1, order: "piece_major", name: undefined });
    await t.projects.runs.startRun(run.id);
    await t.projects.runs.gotoOp(run.id, 1, "op20", "ui", { acknowledge: true });
    expect(t.projects.runs.get(run.id)!.pieces[0]!.ops.map((o) => o.status)).toEqual(["pending", "awaiting_human"]);
    await t.projects.runs.mark("op20", "passed", "", "ui", { runId: run.id, piece: 1 });
    const got = t.projects.runs.get(run.id)!;
    expect(got.cursor?.opId).toBe("op10");
    expect(got.pieces[0]!.ops.map((o) => o.status)).toEqual(["awaiting_human", "passed"]);
  });

  it("Redo from here: that step and the later ones start over; a finished or ended run reopens", async () => {
    const t = await setup({ process: "name: V\nops:\n  - { id: op10, title: A, kind: manual, checklist: [a] }\n  - { id: op20, title: B, kind: manual, checklist: [b] }\n  - { id: op30, title: Good?, kind: check, question: Is it good? }\n" });
    const run = t.projects.runs.createRun({ processId: t.processId, quantity: 1, order: "piece_major", name: undefined });
    await t.projects.runs.startRun(run.id);
    await t.projects.runs.checklistDone(run.id, 1, "op10");
    await t.projects.runs.checklistDone(run.id, 1, "op20");
    await t.projects.runs.checkAnswer(run.id, 1, "op30", false); // "This is scrap"
    expect(t.projects.runs.get(run.id)!.pieces[0]!.ops[2]!.status).toBe("failed");
    const r = await t.projects.runs.redoFrom(run.id, 1, "op10", "ui");
    expect(r.reset).toEqual(["Op 10 A", "Op 20 B", "Op 30 Good?"]);
    let got = t.projects.runs.get(run.id)!;
    expect(got.cursor).toEqual({ piece: 1, opId: "op10" });
    expect(got.pieces[0]!.ops.map((o) => o.status)).toEqual(["awaiting_human", "pending", "pending"]);
    // ended runs come back too
    await t.projects.runs.abortRun(run.id);
    await t.projects.runs.redoFrom(run.id, 1, "op20", "copilot");
    got = t.projects.runs.get(run.id)!;
    expect(got.status).toBe("active");
    expect(got.cursor).toEqual({ piece: 1, opId: "op20" });
    expect(t.projects.runs.open().map((x) => x.id)).toContain(run.id);
  });

  it("Set aside: active runs pause where they are and the copilot's waiting requests go; Resume carries on", async () => {
    const t = await setup();
    const run = t.projects.runs.createRun({ processId: t.processId, quantity: 1, order: "piece_major", name: undefined });
    await t.projects.runs.startRun(run.id);
    t.projects.runs.requestMark("op20", "skipped", "Probed by hand", "copilot");
    expect(t.projects.runs.requests().length).toBe(2); // the checklist + the mark request
    const r = await t.projects.runs.setAside("ui");
    expect(r).toMatchObject({ paused: [run.name], dropped: 1, stillRunning: [] });
    expect(t.projects.runs.get(run.id)!.status).toBe("paused");
    expect(t.projects.runs.requests()).toEqual([]);
    await t.projects.runs.startRun(run.id);
    expect(t.projects.runs.get(run.id)!.cursor).toEqual({ piece: 1, opId: "op10" });
    expect(req(t, run.id)).toMatchObject({ kind: "checklist", opId: "op10" });
  });

  it("no open run: marking a step says how to start one there", async () => {
    const t = await setup();
    const run = t.projects.runs.createRun({ processId: t.processId, quantity: 1, order: "piece_major", name: "Board 1" });
    await t.projects.runs.abortRun(run.id);
    expect(() => t.projects.runs.requestMark("op20", "passed", "done", "copilot")).toThrow(/"Board 1", is aborted.*Start here/);
  });
});
