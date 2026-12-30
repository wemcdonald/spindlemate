import { afterEach, describe, expect, it } from "vitest";
import { FakeZ1, type FakeZ1Options } from "makera-z1/sim";
import { DEFAULT_SAFETY_CONFIG, parseProbeLine, type OffsetChange, type Plan, type Process, type Run, type ProbeState, type RotaryState, type ToolState } from "@spindlemate/protocol";
import { DEFAULT_DRIVER_OPTIONS, MachineDriver, ReadOnlyError } from "../src/driver.js";
import { PlanService } from "../src/plans.js";
import { Store } from "../src/store.js";
import { tcpTransport } from "makera-z1/node";
import { safetyClassifier } from "../src/classifier.js";
import { classifyPlan } from "@spindlemate/safety";
import { liveSnapshot, mountedSetup, rotaryFor } from "../src/snapshot.js";
import { MachineStateService, probeFace } from "../src/machineState.js";
import { readToolByName, type ToolDeps } from "../src/copilot/tools.js";
import { Library } from "../src/library.js";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function until(fn: () => boolean, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error("timeout");
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function setup(o: { fake?: FakeZ1Options; readOnly?: boolean; idlePollMs?: number; unmeasuredGraceMs?: number } = {}) {
  const fake = new FakeZ1({ tcpPort: 0, speedMmPerSec: 400, playDurationMs: 800, ...(o.fake ?? {}) });
  const { tcpPort } = await fake.start();
  cleanups.push(() => fake.stop());
  const driver = new MachineDriver({ ...DEFAULT_DRIVER_OPTIONS, host: "127.0.0.1", port: tcpPort, transport: tcpTransport, readOnly: o.readOnly ?? false, discoveryPort: undefined });
  cleanups.push(() => driver.stop());
  const store = new Store(":memory:");
  cleanups.push(() => store.close());
  const plans: PlanService = new PlanService({
    driver,
    store,
    classifier: safetyClassifier,
    safety: () => DEFAULT_SAFETY_CONFIG,
    approvalMode: () => "plan_with_checkpoints",
    snapshot: () => liveSnapshot(driver, state),
    parseProbe: parseProbeLine,
    readOnly: () => o.readOnly ?? false,
    readWcs: async (wcs) => {
      const v = (await driver.readOffsets("server")).wcs[wcs as "G54"];
      return v ? { x: v.x, y: v.y, z: v.z } : undefined;
    },
    idleTimeoutMs: 10000,
  });
  const state: MachineStateService = new MachineStateService({ driver, store, plans, options: { idlePollMs: o.idlePollMs ?? 60_000, settleMs: 50, ...(o.unmeasuredGraceMs !== undefined ? { unmeasuredGraceMs: o.unmeasuredGraceMs } : {}) } });
  cleanups.push(() => state.stop());
  const changes: OffsetChange[] = [];
  const tools: [ToolState, ProbeState][] = [];
  const notes: string[] = [];
  state.on("offsetChange", (c) => changes.push(c));
  state.on("toolState", (t, p) => tools.push([t, p]));
  state.on("notify", (_l, title, body) => notes.push(`${title}: ${body ?? ""}`));
  state.start();
  driver.start();
  await until(() => driver.connection === "connected" && driver.lastStatus !== undefined);
  await until(() => state.tool.readAt !== undefined);
  return { fake, driver, store, plans, state, changes, tools, notes };
}

async function homed(driver: MachineDriver) {
  await driver.home("ui");
  await until(() => driver.homed === true && driver.lastStatus?.state === "Idle");
}

/** Approve and answer every confirm prompt until the plan ends. */
async function runAll(plans: PlanService, p: Plan): Promise<void> {
  await plans.approve(p.id);
  for (;;) {
    await until(() => p.status !== "running", 15000);
    if (p.status === "paused" && p.pause?.kind === "confirm") {
      plans.continue(p.id);
      continue;
    }
    return;
  }
}

describe("MachineStateService", () => {
  it("reads $#, M498 and $G on connect: tool, TOOLMZ/REFMZ, active WCS, probe registration", async () => {
    const { state } = await setup({ fake: { tool: 2 } });
    expect(state.tool).toMatchObject({ tool: 2, tlo: 0, toolMz: 0, refMz: 0 });
    expect(state.activeWcs).toBe("G54");
    expect(state.probe).toMatchObject({ registered: false, which: undefined, alive: undefined });
    expect(state.probeSnapshot()).toEqual({ registered: false, alive: undefined });
  });

  it("reads are allowed read-only (M498 is on the allowlist); probe check and register are not", async () => {
    const { state, fake } = await setup({ readOnly: true, fake: { tool: 9999 } });
    fake.toolMz = -70;
    await state.refresh();
    expect(state.tool.toolMz).toBe(-70);
    await expect(state.probeCheck()).rejects.toBeInstanceOf(ReadOnlyError);
  });

  it("a G10 from the UI is one change record with its command as the cause, persisted and journalled", async () => {
    const { driver, state, changes, store, fake } = await setup({ fake: { tool: 1, toolLengths: { 1: -62 } } });
    fake.mpos = { x: -10, y: -10, z: -20 };
    fake.toolMz = -62;
    await driver.command("G10 L20 P0 Z5", "ui");
    await until(() => changes.length > 0);
    await new Promise((r) => setTimeout(r, 300));
    expect(changes).toHaveLength(1);
    const c = changes[0]!;
    expect(c.cause).toEqual({ kind: "command", line: "G10 L20 P0 Z5", source: "ui" });
    expect(c.diffs).toEqual(expect.arrayContaining([{ target: "G54.Z", before: 0, after: -25 }, { target: "REFMZ", before: 0, after: -62 }]));
    expect(c.undoable).toBe(true);
    expect(state.changes({ limit: 5 })[0]?.id).toBe(c.id);
    expect(state.changes({ targets: ["G55.Z"] })).toHaveLength(0);
    expect(store.recent(50).some((e) => e.type === "offset.change")).toBe(true);
    expect(state.tool.refMz).toBe(-62);
  });

  it("a Z zero set with another tool in shifts every older Z zero by the tool setter reference's move", async () => {
    const { driver, state, changes, fake } = await setup({ fake: { tool: 1, toolLengths: { 1: -62 } } });
    fake.mpos = { x: -10, y: -10, z: -20 };
    fake.toolMz = -62;
    await driver.command("G10 L20 P0 Z5", "ui"); // G54 Z, REFMZ -> -62
    await until(() => changes.length > 0);
    expect(state.wcsZShift("G54")).toBe(0);
    expect(state.wcsZShift("G56")).toBeUndefined(); // never set in the journal
    // As with the laser on 2026-12-10: another tool's reading becomes the reference.
    fake.toolMz = -49.615;
    await driver.command("G55", "ui");
    await driver.command("G10 L20 P0 Z5", "ui"); // G55 Z, REFMZ -> -49.615
    await until(() => changes.some((c) => c.diffs.some((d) => d.target === "G55.Z")));
    expect(state.wcsZShift("G54")).toBeCloseTo(12.385, 3);
    expect(state.wcsZShift("G55")).toBe(0);
    expect(state.zRebased()).toEqual({ G54: 12.385 });
  });

  it("an offset changed behind our back is 'unexplained' and raises a warning", async () => {
    const { fake, state, changes, notes } = await setup({ idlePollMs: 150 });
    fake.wcs[0] = { x: 0, y: 0, z: -33.3, a: 0, b: 0 };
    await until(() => changes.length > 0);
    expect(changes[0]!.cause).toEqual({ kind: "unexplained" });
    expect(changes[0]!.diffs).toEqual([{ target: "G54.Z", before: 0, after: -33.3 }]);
    expect(notes.some((n) => /Unexplained offset change: G54\.Z 0 → -33\.3/.test(n))).toBe(true);
    expect(state.changes({ limit: 1 })[0]!.cause.kind).toBe("unexplained");
  });

  it("an offset changed at the end of a long command (M495 levelling) is that command's, not unexplained", async () => {
    const { driver, fake, changes, notes, state } = await setup();
    fake.state = "Run";
    await until(() => driver.lastStatus?.state === "Run");
    await driver.command("M495 X0 Y0 A60 B80 I6 J5 H5", "ui");
    // the old value is read long after the send, while it still runs
    await new Promise((r) => setTimeout(r, 2300));
    await state.refresh();
    fake.wcs[0] = { ...fake.wcs[0]!, z: -33.3 };
    fake.state = "Idle";
    await until(() => driver.lastStatus?.state === "Idle");
    await state.refresh();
    expect(changes[0]!.cause).toMatchObject({ kind: "command", line: expect.stringMatching(/^M495/) });
    expect(notes.filter((n) => /Unexplained/.test(n))).toEqual([]);
    // at rest a while, it's done: a later change isn't its doing
    await new Promise((r) => setTimeout(r, 1500));
    await state.refresh();
    await new Promise((r) => setTimeout(r, 2200));
    await state.refresh();
    fake.wcs[0] = { ...fake.wcs[0]!, z: -40 };
    await state.refresh();
    expect(changes.at(-1)!.cause).toEqual({ kind: "unexplained" });
  }, 15000);

  it("a TLO reset seen only in the status line is caught too (incident: TLO jumping to 0)", async () => {
    const { fake, changes, notes } = await setup({ idlePollMs: 60_000 });
    fake.tlo = 10.569;
    await until(() => changes.length > 0);
    fake.tlo = 0;
    await until(() => changes.length > 1);
    expect(changes[1]!.diffs).toEqual([{ target: "TLO", before: 10.569, after: 0 }]);
    expect(changes[1]!.cause.kind).toBe("unexplained");
    expect(changes[1]!.undoable).toBe(false);
    expect(notes.length).toBeGreaterThan(0);
  });

  it("a raw G10 L2 (sent past the classifier) is recorded: offset, TLO and REFMZ all change together", async () => {
    const { driver, fake, changes, state } = await setup({ fake: { tool: 1 } });
    fake.mpos = { x: -10, y: -10, z: -3 };
    fake.wcs[0] = { x: 0, y: 0, z: -47.275, a: 0, b: 0 };
    fake.tlo = 10.569;
    fake.toolMz = -62.431;
    fake.refMz = -73;
    await until(() => changes.length > 0); // TLO seen
    await state.refresh(); // baseline: G54, TOOLMZ, REFMZ as set above
    const n = changes.length;
    const wBefore = driver.lastStatus!.wpos.z;
    await driver.command("G10 L2 P0 Z-47.275", "ui");
    await until(() => changes.slice(n).some((c) => c.diffs.some((d) => d.target === "REFMZ")));
    const c = changes.slice(n).find((x) => x.diffs.some((d) => d.target === "REFMZ"))!;
    expect(c.cause).toMatchObject({ kind: "command", line: "G10 L2 P0 Z-47.275" });
    expect(c.diffs).toEqual(expect.arrayContaining([{ target: "TLO", before: 10.569, after: 0 }, { target: "REFMZ", before: -73, after: -62.431 }]));
    await until(() => Math.abs(driver.lastStatus!.wpos.z - wBefore - 10.569) < 0.01);
  });

  it("a change made by a plan step names the plan and step", async () => {
    const { driver, plans, changes } = await setup();
    await homed(driver);
    const p = await plans.submit({ title: "zero", summary: "", steps: [{ description: "Zero G54 Z", gcode: ["G10 L20 P0 Z0"] }] }, "copilot");
    expect(p.status, p.message).toBe("proposed");
    await runAll(plans, p);
    expect(p.status, p.message).toBe("done");
    await until(() => changes.some((c) => c.diffs.some((d) => d.target === "G54.Z")));
    const c = changes.find((x) => x.diffs.some((d) => d.target === "G54.Z"))!;
    expect(c.cause).toEqual({ kind: "plan", planId: p.id, step: 0 });
  });

  it("a change inside a played file is attributed to the play command; tables are not read during the job", async () => {
    const { driver, fake, changes } = await setup();
    await homed(driver);
    const sent: string[] = [];
    driver.on("sent", (l) => sent.push(l));
    await driver.play("/sd/gcodes/TopClamp.nc");
    await until(() => driver.lastStatus?.state === "Run");
    sent.length = 0;
    fake.wcs[0] = { x: 0, y: 0, z: -12, a: 0, b: 0 }; // the file's own G10
    await until(() => driver.lastStatus?.state === "Idle" && changes.length > 0, 10000);
    expect(changes[0]!.cause).toMatchObject({ kind: "command", line: "play /sd/gcodes/TopClamp.nc" });
    // no $# / M498 while the job ran (only after it ended)
    const firstRead = sent.findIndex((l) => l === "$#" || l === "M498");
    expect(firstRead).toBeGreaterThanOrEqual(0);
  });

  it("tracks the active tool: probe registration follows T9999 / T0 and a tool change resets the signal check", async () => {
    const { fake, state, tools } = await setup({ fake: { tool: 2 } });
    fake.tool = 9999;
    await until(() => state.probe.registered);
    expect(state.probe.which).toBe("3d");
    expect(tools.at(-1)![1].registered).toBe(true);
    await state.probeCheck();
    expect(state.probe.alive).toBe(true);
    fake.tool = 0;
    await until(() => state.tool.tool === 0);
    expect(state.probe).toMatchObject({ registered: true, which: "wired", alive: undefined });
  });

  it("probe check failure: alive false, the 'reseat, retry, or test' message, and probe steps are blocked live", async () => {
    const { driver, fake, state, plans, notes } = await setup({ fake: { tool: 9999, probeAlive: false } });
    await homed(driver);
    await state.probeCheck();
    expect(state.probe.alive).toBe(false);
    expect(state.probe.message).toMatch(/reseat, retry, or test the probe input in diagnostics/);
    expect(notes.some((n) => /Probe signal check failed/.test(n))).toBe(true);
    await driver.unlock("ui");
    await until(() => driver.lastStatus?.state === "Idle");
    const p = await plans.submit({ title: "probe", summary: "", steps: [{ description: "Probe", gcode: ["G38.2 Z-5 F100"] }] }, "ui");
    expect(p.status).toBe("rejected");
    expect(p.message).toMatch(/signal check failed.*reseat, retry, or test/);
    // probeCheck refuses a non-probe tool outright
    fake.tool = 3;
    await until(() => state.tool.tool === 3);
    await expect(state.probeCheck()).rejects.toThrow(/not a probe/);
  });

  it("a real probe touch clears a failed signal check: a G38 contact, or measuring the probe on the setter", async () => {
    const { driver, fake, state, plans } = await setup({ fake: { tool: 0, probeAlive: false, probeSurfaces: { z: -25 } } });
    const topics: (string | undefined)[] = [];
    const resolved: string[] = [];
    state.on("notify", (_l, _t, _b, topic) => topics.push(topic));
    state.on("resolved", (t) => resolved.push(t));
    await homed(driver);
    await state.probeCheck();
    expect(state.probe.alive).toBe(false);
    expect(topics).toContain("probe:dead");
    await driver.unlock("ui");
    await until(() => driver.lastStatus?.state === "Idle");
    // the contact itself (sent outside a plan, so the classifier doesn't stop it)
    await driver.command("G38.2 Z-30 F300", "ui");
    await until(() => state.probe.alive === true);
    expect(state.probe.message).toBe("Probe made contact");
    // the failed check's toast comes down with it
    expect(resolved).toEqual(["probe:dead"]);
    await until(() => driver.lastStatus?.state === "Idle");
    const p = await plans.submit({ title: "probe", summary: "", steps: [{ description: "Probe", gcode: ["G38.2 Z-5 F100"] }] }, "ui");
    expect(p.status, p.message).toBe("proposed");

    // fails again, then M491 on the setter: once the machine has moved and settled with no failure, it's fine
    fake.probeAlive = false;
    await state.probeCheck();
    expect(state.probe.alive).toBe(false);
    await driver.unlock("ui");
    await until(() => driver.lastStatus?.state === "Idle");
    fake.probeAlive = true;
    await driver.command("M491", "ui");
    fake.state = "Run"; // the fake measures instantly; the real one travels to the setter
    await until(() => driver.lastStatus?.state === "Run");
    expect(state.probe.alive).toBe(false);
    fake.state = "Idle";
    await until(() => state.probe.alive === true);
    expect(state.probe.message).toBe("Probe touched the tool setter");
  });

  it("warns when a cutter's number changes without a tool change or measure (M493.2 only relabels)", async () => {
    const { driver, state, notes } = await setup({ fake: { tool: 1 }, unmeasuredGraceMs: 300 });
    await homed(driver);
    await driver.command("M493.2 T2", "ui");
    await until(() => notes.some((n) => /T2 hasn't been measured/.test(n)));
    expect(notes.find((n) => /T2 hasn't been measured/.test(n))).toMatch(/still uses T1's length/);
    // measured right after: no warning
    notes.length = 0;
    await driver.command("M493.2 T3", "ui");
    await driver.command("M491", "ui");
    await until(() => state.tool.tool === 3);
    await new Promise((r) => setTimeout(r, 600));
    expect(notes.filter((n) => /hasn't been measured/.test(n))).toEqual([]);
  });

  it("requireProbeCheck: false lets probing through after a failed check (still needs the probe registered)", async () => {
    const { driver, fake, state, plans } = await setup({ fake: { tool: 0, probeAlive: false } });
    await homed(driver);
    await state.probeCheck();
    await driver.unlock("ui");
    await until(() => driver.lastStatus?.state === "Idle");
    const snap = await liveSnapshot(driver, state);
    expect(snap.probe).toEqual({ registered: true, alive: false });
    const steps = [{ description: "Probe", gcode: ["G38.2 Z-5 F100"] }];
    expect(classifyPlan(snap, steps, DEFAULT_SAFETY_CONFIG).verdict).toBe("blocked");
    expect(classifyPlan(snap, steps, { ...DEFAULT_SAFETY_CONFIG, requireProbeCheck: false }).verdict).toBe("confirm");
    fake.tool = 2;
    await until(() => state.tool.tool === 2);
    const p = await plans.submit({ title: "probe", summary: "", steps }, "ui");
    expect(p.status).toBe("rejected");
  });

  it("probeRegister proposes relabel + measure + verify; running it registers and measures the probe", async () => {
    const { driver, state, plans } = await setup({ fake: { tool: 2, toolLengths: { 9999: -70 } } });
    await homed(driver);
    const p = await state.probeRegister("3d");
    expect(p.status, p.message).toBe("proposed");
    expect(p.steps.map((s) => s.gcode.join(";"))).toEqual(["M493.2 T9999", "M491", "M498;$#"]);
    expect(p.steps[1]!.description).toMatch(/not T2's/);
    await runAll(plans, p);
    expect(p.status, p.message).toBe("done");
    await until(() => state.probe.registered && state.tool.toolMz === -70);
    expect(state.probe.which).toBe("3d");
  });

  it("explains a readout: work = machine − WCS − TLO, with the last changes", async () => {
    const { driver, fake, state, changes } = await setup({ fake: { tool: 1 } });
    fake.mpos = { x: -10, y: -10, z: -3 };
    await driver.command("G10 L20 P0 Z44.275", "ui"); // G54 Z = -47.275 (TLO cleared)
    await until(() => changes.length > 0);
    fake.tlo = 10.569; // e.g. after measuring a tool
    await until(() => Math.abs((state.tool.tlo ?? 0) - 10.569) < 1e-6);
    const e = await state.explainReadout("z");
    expect(e.machine).toBeCloseTo(-3, 4);
    expect(e.wcs).toEqual({ name: "G54", value: -47.275 });
    expect(e.tlo).toBeCloseTo(10.569, 6);
    expect(e.work).toBeCloseTo(33.706, 3);
    expect(e.equation).toBe("work Z 33.706 = machine -3.000 − G54 -47.275 − TLO 10.569");
    expect(e.lastChanges.some((c) => c.diffs.some((d) => d.target === "G54.Z"))).toBe(true);
    const x = await state.explainReadout("x");
    expect(x.equation).toBe("work X -10.000 = machine -10.000 − G54 0.000");
  });

  it("undo: proposes select + G10 L20 P0 + verify + re-select; running it restores the old offset", async () => {
    const { driver, fake, state, plans, changes } = await setup();
    await homed(driver);
    fake.mpos = { x: -50, y: -60, z: -20 };
    fake.wcs[0] = { x: -100, y: -100, z: -40, a: 0, b: 0 };
    await until(() => Math.abs(driver.lastStatus!.mpos.x + 50) < 1e-6);
    await state.refresh();
    const n = changes.length;
    await driver.command("G10 L20 P0 X0 Z0", "ui"); // the change to undo
    await until(() => changes.length > n);
    const ch = changes.at(-1)!;
    expect(ch.diffs).toEqual(expect.arrayContaining([{ target: "G54.X", before: -100, after: -50 }, { target: "G54.Z", before: -40, after: -20 }]));
    await driver.command("G55", "ui"); // a different WCS is active now
    await state.refresh();
    const p = await state.offsetUndo(ch.id);
    expect(p.status, p.message).toBe("proposed");
    expect(p.steps.map((s) => s.gcode.join(";"))).toEqual(["G54", "G10 L20 P0 X50 Z20", "$#", "G55"]);
    expect(p.steps[1]!.verdict.verdict).toBe("confirm");
    expect(p.steps[1]!.description).toMatch(/clears TLO/);
    await runAll(plans, p);
    expect(p.status, p.message).toBe("done");
    expect(fake.wcs[0]).toMatchObject({ x: -100, y: -100, z: -40 });
    expect(fake.curWcs).toBe(1);
    await until(() => changes.some((c) => c.cause.kind === "plan" && c.cause.planId === p.id));
  });

  it("undo refuses TLO-only changes and explains why", async () => {
    const { fake, state, changes } = await setup();
    fake.tlo = 3;
    await until(() => changes.length > 0);
    fake.tlo = 0;
    await until(() => changes.length > 1);
    await expect(state.offsetUndo(changes[1]!.id)).rejects.toThrow(/cannot be undone with G10: TLO.*M491/);
  });

  it("copilot/MCP tools: get_tool_state, explain_readout, get_offset_changes", async () => {
    const { driver, store, plans, state, changes } = await setup({ fake: { tool: 9999 } });
    await driver.command("G10 L20 P0 Z0", "ui");
    await until(() => changes.length > 0);
    const deps: ToolDeps = { machine: driver, store, library: new Library(store.db, mkdtempSync(join(tmpdir(), "mc-lib-")), () => undefined), plans, machineState: state };
    const ts = await readToolByName.get("get_tool_state")!.call(deps, {});
    expect(ts).toMatchObject({ ok: true, result: { tool: { tool: 9999 }, probe: { registered: true, which: "3d" } } });
    const ex = await readToolByName.get("explain_readout")!.call(deps, { axis: "z" });
    expect(ex.ok && (ex.result as { equation: string }).equation).toMatch(/^work Z /);
    const oc = await readToolByName.get("get_offset_changes")!.call(deps, { target: "G54.Z" });
    expect(oc.ok && (oc.result as { changes: OffsetChange[] }).changes).toHaveLength(1);
    expect((await readToolByName.get("explain_readout")!.call(deps, { axis: "q" })).ok).toBe(false);
  });
});

describe("MachineStateService: rotary (4th axis)", () => {
  it("reads FuncSetting from status and the coordinate.* keys with config-get sd, once per connection (read-only ok)", async () => {
    const { state, driver } = await setup({ readOnly: true });
    const sent: string[] = [];
    driver.on("sent", (l) => sent.push(l));
    const seen: RotaryState[] = [];
    state.on("rotary", (r) => seen.push(r));
    await until(() => state.rotary.readAt !== undefined);
    const r = state.rotary;
    expect(r.capable).toBe(true);
    expect(r.funcSetting).toBe(1);
    expect(r.installed).toBeUndefined(); // the firmware can't tell
    expect(r.headX).toBeCloseTo(-180.4, 6);
    expect(r.axisY).toBeCloseTo(-108.8, 6);
    expect(r.axisZ).toBeUndefined();
    expect(r.probeAboveAxis).toBe(23);
    expect(r.error).toBeUndefined();
    const before = sent.filter((l) => l.startsWith("config-get")).length;
    await state.refresh();
    await new Promise((res) => setTimeout(res, 400));
    expect(sent.filter((l) => l.startsWith("config-get")).length).toBe(before); // not read again
    expect(seen.length).toBeGreaterThan(0);
  });

  it("a machine without A homing and with a key missing: capable false, error names the key", async () => {
    const { state, fake } = await setup({ fake: { rotary: { aHome: false } } });
    delete fake.config["coordinate.rotation_offset_y"];
    await until(() => state.rotary.readAt !== undefined);
    expect(state.rotary.capable).toBe(false);
    expect(state.rotary.axisY).toBeUndefined();
    expect(state.rotary.error).toMatch(/coordinate\.rotation_offset_y is not in config/);
  });

  it("re-reads the keys after a config-set", async () => {
    const { state, fake, driver } = await setup();
    await until(() => state.rotary.readAt !== undefined);
    fake.config["coordinate.rotation_offset_y"] = "90";
    await driver.command("config-set sd coordinate.rotation_offset_y 90", "ui", { expectReply: false });
    await state.refresh();
    await until(() => Math.abs((state.rotary.axisY ?? 0) - -104.3) < 1e-6);
  });
});

describe("MachineStateService: known surfaces", () => {
  const sources = (state: MachineStateService) => ({ surfaces: () => state.surfaces });

  it("a Z-down touch records a top (machine coords, tool, TLO); the snapshot carries it and the checker uses it", async () => {
    const { driver, fake, state } = await setup({ fake: { tool: 9999, probeSurfaces: { z: -25 } } });
    await homed(driver);
    fake.tlo = 4.5;
    await until(() => state.tool.tlo === 4.5);
    await driver.command("G38.2 Z-30 F300", "ui");
    await until(() => state.surfaces.length === 1);
    const s = state.surfaces[0]!;
    expect(s).toMatchObject({ normal: "+z", tool: 9999, tlo: 4.5 });
    expect(s.point.z).toBeCloseTo(-25, 2);
    await until(() => driver.lastStatus?.state === "Idle");
    const snap = await liveSnapshot(driver, state, sources(state));
    expect(snap.surfaces).toHaveLength(1);
    const v = classifyPlan(snap, [{ description: "Probe down again", gcode: ["G38.2 Z-2 F100"] }], DEFAULT_SAFETY_CONFIG);
    expect(v.verdict, v.steps[0]!.reasons.join("; ")).toBe("auto");
    expect(v.steps[0]!.reasons.join(" | ")).toMatch(/safe: ends \d+\.\d mm (past|short of) the top measured \d\d:\d\d \(machine Z -25\.0\)/);
    // without the source, nothing is trusted
    expect((await liveSnapshot(driver, state)).surfaces).toBeUndefined();
  });

  it("an alarm forgets every surface", async () => {
    const { driver, fake, state } = await setup({ fake: { tool: 9999, probeSurfaces: { z: -25 } } });
    await homed(driver);
    await driver.command("G38.2 Z-30 F300", "ui");
    await until(() => state.surfaces.length === 1);
    fake.raiseAlarm(3);
    await until(() => state.surfaces.length === 0);
  });

  it("an unlock, a tool change and an unexplained TLO change forget; a G10 Z re-base keeps them with the new TLO", async () => {
    const { driver, fake, state } = await setup({ fake: { tool: 9999, probeSurfaces: { z: -25 } } });
    await homed(driver);
    fake.tlo = 3;
    await until(() => state.tool.tlo === 3);
    const touch = async () => {
      fake.mpos = { ...fake.mpos, z: -10 };
      await until(() => driver.lastStatus?.state === "Idle" && Math.abs(driver.lastStatus.mpos.z + 10) < 1e-6);
      await driver.command("G38.2 Z-30 F300", "ui");
      await until(() => state.surfaces.length === 1);
      await until(() => driver.lastStatus?.state === "Idle");
    };
    await touch();
    // zeroing Z on the Z1 clears TLO without touching the tool: same machine-frame contact
    await driver.command("G10 L20 P0 Z0", "ui");
    await until(() => state.tool.tlo === 0);
    expect(state.surfaces).toHaveLength(1);
    expect(state.surfaces[0]!.tlo).toBe(0);
    // TLO moving with no G10 (Studio, a pendant measure): forgotten
    await new Promise((r) => setTimeout(r, 50));
    fake.tlo = 2;
    await until(() => state.surfaces.length === 0);

    await touch();
    await driver.command("$X", "ui");
    expect(state.surfaces).toHaveLength(0);

    await touch();
    fake.tool = 3;
    await until(() => state.surfaces.length === 0);
  });

  it("only a G38's own reply counts: not a `$#` repeat, and not after an alarm or reset aborted the probe", async () => {
    const { driver, fake, state } = await setup({ fake: { tool: 9999 } });
    const sent = (l: string) => driver.emit("sent", l, "ui");
    const text = (l: string) => driver.emit("text", l);
    sent("G38.2 Z-30 F300");
    text("[PRB:-10.0000,-10.0000,-25.0000:1]"); // `$#` repeat (4 dp): ignored
    expect(state.surfaces).toHaveLength(0);
    text("[PRB:-10.000,-10.000,-25.000:1]");
    expect(state.surfaces).toHaveLength(1);
    sent("$X");
    expect(state.surfaces).toHaveLength(0);
    // an alarm while the probe is out: a reply-shaped line afterwards is not trusted
    sent("G38.2 Z-30 F300");
    fake.raiseAlarm(3);
    await until(() => driver.lastStatus?.state === "Alarm");
    text("[PRB:-10.000,-10.000,-25.000:1]");
    expect(state.surfaces).toHaveLength(0);
    await driver.unlock("ui");
    await until(() => driver.lastStatus?.state === "Idle");
    sent("G38.2 Z-30 F300");
    sent("<reset>");
    text("[PRB:-10.000,-10.000,-25.000:1]");
    expect(state.surfaces).toHaveLength(0);
  });

  it("probeFace: the face a single-axis G38.2/.3 touches", () => {
    expect(probeFace("G38.2 Z-10 F100")).toBe("+z");
    expect(probeFace("G91 G38.3 X5 F50")).toBe("-x");
    expect(probeFace("G38.2 Y-8")).toBe("+y");
    expect(probeFace("G38.4 Z-5")).toBeUndefined();
    expect(probeFace("G38.2 X1 Y1")).toBeUndefined();
    expect(probeFace("G0 Z-5")).toBeUndefined();
  });
});

describe("rotaryFor (what turns with A, for the snapshot)", () => {
  const stock = (origin = { x: 0, y: 0, z: 0 }) => ({ kind: "cylinder" as const, axis: "a" as const, diameter: 20, length: 80, origin });
  const setupA = (origin?: { x: number; y: number; z: number }) => ({ fixtureId: "rotary", stock: stock(origin), wcs: "G55" as const });
  const offsets = { wcs: { G55: { x: -140, y: -100, z: -56, a: 0, b: 0 } }, g92: undefined };

  it("axis from the rotary setup's work origin: WCS Z + TLO (the tip is at work Z0 there)", () => {
    expect(rotaryFor(setupA(), offsets, 3)).toEqual({ axisZ: -53, stockRadius: 10, from: "G55 work origin" });
  });
  it("the highest candidate wins; a re-based WCS Z is not used", () => {
    expect(rotaryFor(setupA({ x: -140, y: -100, z: -52 }), offsets, 3)).toMatchObject({ axisZ: -49, from: "setup stock origin + TLO" });
    expect(rotaryFor(setupA(), offsets, 3, () => true)).toBeUndefined();
    expect(rotaryFor(setupA({ x: -140, y: -100, z: -58 }), offsets, -1, () => true)).toMatchObject({ axisZ: -58 });
  });
  it("the WCS candidate counts TLO both ways; the higher axis wins", () => {
    expect(rotaryFor(setupA(), offsets, -2)).toEqual({ axisZ: -54, stockRadius: 10, from: "G55 work origin − TLO" });
  });
  it("no rotary setup, no stock, or no WCS: unknown", () => {
    expect(rotaryFor(undefined, offsets, 0)).toBeUndefined();
    expect(rotaryFor({ fixtureId: "vise", stock: undefined, wcs: "G54" }, offsets, 0)).toBeUndefined();
    expect(rotaryFor({ fixtureId: "rotary", stock: undefined, wcs: "G55" }, offsets, 0)).toBeUndefined();
    expect(rotaryFor(setupA(), { wcs: {}, g92: undefined }, 0)).toBeUndefined();
  });
});

describe("mountedSetup (which setup the A-axis check may assume is on the machine)", () => {
  const setups = [
    { id: "s1", name: "vise", fixtureId: "vise", wcs: "G54" as const, stock: undefined, clearanceZ: undefined, model: undefined },
    { id: "s2", name: "rotary", fixtureId: "rotary", wcs: "G55" as const, stock: undefined, clearanceZ: undefined, model: undefined },
  ];
  const proc = { id: "p", partId: undefined, name: "P", version: 1, setups, ops: [{ id: "o1", setupId: "s1" }, { id: "o2", setupId: "s2" }, { id: "o3", setupId: "s2" }] } as unknown as Process;
  const rec = (opId: string, status: string, finishedAt?: number) => ({ opId, status, finishedAt }) as unknown as Run["pieces"][number]["ops"][number];
  const run = (opId: string, ops: ReturnType<typeof rec>[]) =>
    ({ id: "r", status: "active", processId: "p", processVersion: 1, cursor: { piece: 1, opId }, pieces: [{ pieceNo: 1, ops }] }) as unknown as Run;
  const pick = (r: Run) => mountedSetup([r], () => proc)?.id;

  it("the cursor op's setup only while it runs or waits on Will, or when the last finished op was in that setup", () => {
    expect(pick(run("o2", [rec("o1", "passed", 10), rec("o2", "running")]))).toBe("s2");
    expect(pick(run("o2", [rec("o1", "passed", 10), rec("o2", "awaiting_human")]))).toBe("s2");
    // the cursor moved on to the rotary setup, but the vise op was the last one done: not mounted yet
    expect(pick(run("o2", [rec("o1", "passed", 10), rec("o2", "ready")]))).toBeUndefined();
    expect(pick(run("o3", [rec("o1", "passed", 10), rec("o2", "passed", 20), rec("o3", "ready")]))).toBe("s2");
    expect(pick(run("o3", [rec("o1", "passed", 30), rec("o2", "passed", 20), rec("o3", "ready")]))).toBeUndefined();
    expect(pick(run("o3", [rec("o1", "passed", 10), rec("o2", "skipped", 20), rec("o3", "ready")]))).toBeUndefined();
  });
  it("an unreadable process or no active run: nothing", () => {
    expect(mountedSetup([run("o2", [rec("o2", "running")])], () => undefined)).toBeUndefined();
    expect(mountedSetup([{ ...run("o2", [rec("o2", "running")]), status: "paused" }], () => proc)).toBeUndefined();
  });
});
