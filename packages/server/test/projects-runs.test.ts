import { afterEach, describe, expect, it } from "vitest";
import type { HumanRequest, Offsets } from "@mc/protocol";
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

async function setup(opts: { process?: string; store?: Store; readOffsets?: () => Promise<Offsets> } = {}): Promise<T> {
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
  const pr = projectsRig({ store: r.store, plans: r.plans, jobs, library: r.library, machine, ...(opts.readOffsets ? { readOffsets: opts.readOffsets } : {}) });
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
    // skip to the measure op on piece 1 by overriding the machine ops
    await t.projects.runs.checklistDone(run.id, 1, "op10");
    await expect(t.projects.runs.override(run.id, 1, "op20", "  ")).rejects.toThrow(/reason/);
    await t.projects.runs.override(run.id, 1, "op20", "Indicated by hand: 0.02");
    await t.projects.runs.override(run.id, 1, "op30", "Probed by hand");
    await t.projects.runs.measure(run.id, 1, "op40", { stem_d: 20.66 });
    const r = req(t, run.id);
    expect(r).toMatchObject({ kind: "gate_failed", opId: "op40" });
    expect(r?.kind === "gate_failed" && r.failures[0]).toMatch(/stem_d 20.6 −0.03\/\+0.03: measured 20.66 \(\+0.06\)/);
    await t.projects.runs.retry(run.id, 1, "op40");
    expect(req(t, run.id)?.kind).toBe("measure");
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
    expect(r?.kind === "start_op" && r.blockedBy).toEqual(["Needs T2; the active tool is T1"]);
    await expect(t.projects.runs.startOp(run.id, 1, "op10", "copilot")).rejects.toThrow(/Only a person starts a cut/);
    await expect(t.projects.runs.startOp(run.id, 1, "op10", "mcp")).rejects.toThrow(/Only a person starts a cut/);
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
      "",
    ].join("\n");
    let reads = 0;
    const t = await setup({
      process: proc,
      readOffsets: async () => {
        reads++;
        return { wcs: { G55: { x: -12.004, y: 0, z: 14.211, a: 0, b: 0 }, G59: { x: 0, y: 0, z: 14.236, a: 0, b: 0 } } };
      },
    });
    const op = t.projects.processes.latest(t.processId)!.ops[0]!;
    expect(op.kind === "cut" && op.stores).toEqual({ crown_x55: { label: "Crown height at X55, A0°", from: "G59.Z" }, face_x: { label: "Free face X", from: "G55.X" } });
    const run = t.projects.runs.createRun({ processId: t.processId, quantity: 1, order: "piece_major", name: undefined });
    await t.projects.runs.startRun(run.id);
    await t.projects.runs.idle(run.id);
    await t.projects.runs.startOp(run.id, 1, "op10", "ui");
    await until(() => t.projects.runs.get(run.id)!.status === "done");
    expect(reads).toBe(1);
    expect(t.projects.runs.get(run.id)!.pieces[0]!.ops[0]!.values).toEqual({ crown_x55: 14.236, face_x: -12.004 });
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

  it("adopting a new process version resets the remaining ops only", async () => {
    const t = await setup({ process: "name: V\nops:\n  - { id: op10, title: A, kind: manual, checklist: [a] }\n  - { id: op20, title: B, kind: manual, checklist: [b] }\n" });
    const run = t.projects.runs.createRun({ processId: t.processId, quantity: 2, order: "piece_major", name: undefined });
    await t.projects.runs.startRun(run.id);
    await t.projects.runs.checklistDone(run.id, 1, "op10");
    await t.projects.parts.commitFiles(t.partId, { "process.yaml": "name: V\nops:\n  - { id: op10, title: A, kind: manual, checklist: [a] }\n  - { id: op15, title: New, kind: manual, checklist: [n] }\n  - { id: op20, title: B, kind: manual, checklist: [b2] }\n" }, "v2");
    const v1 = run.processVersion;
    expect(t.projects.processes.latest(t.processId)?.version).toBe(v1 + 1);
    expect(t.projects.runs.get(run.id)!.processVersion).toBe(v1); // stays until adopted
    await t.projects.runs.adoptProcess(run.id, undefined);
    const after = t.projects.runs.get(run.id)!;
    expect(after.processVersion).toBe(v1 + 1);
    expect(after.pieces[0]!.ops.map((o) => `${o.opId}:${o.status}`)).toEqual(["op10:passed", "op15:awaiting_human", "op20:pending"]);
    expect(after.cursor).toEqual({ piece: 1, opId: "op15" });
  });
});
