import { afterEach, describe, expect, it } from "vitest";
import { FakeZ1 } from "makera-z1/sim";
import { DEFAULT_SAFETY_CONFIG, parseProbeLine, type Plan } from "@spindlemate/protocol";
import { DEFAULT_DRIVER_OPTIONS, MachineDriver } from "../src/driver.js";
import { PlanService } from "../src/plans.js";
import { Store } from "../src/store.js";
import { tcpTransport } from "makera-z1/node";
import { safetyClassifier } from "../src/classifier.js";
import { liveSnapshot } from "../src/snapshot.js";
import { probeZ, cornerXY } from "../src/routines.js";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function until(fn: () => boolean, ms = 15000): Promise<void> {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error("timeout");
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function setup(surfaces: ConstructorParameters<typeof FakeZ1>[0] extends infer O ? O extends { probeSurfaces?: infer S } ? S : never : never, tool = 9999) {
  // Default: the 3D probe is registered as the active tool (T9999).
  const fake = new FakeZ1({ tcpPort: 0, speedMmPerSec: 400, probeSurfaces: surfaces, tool });
  const { tcpPort } = await fake.start();
  cleanups.push(() => fake.stop());
  const driver = new MachineDriver({ ...DEFAULT_DRIVER_OPTIONS, host: "127.0.0.1", port: tcpPort, transport: tcpTransport, readOnly: false, discoveryPort: undefined });
  cleanups.push(() => driver.stop());
  driver.start();
  await until(() => driver.connection === "connected" && driver.lastStatus !== undefined);
  const store = new Store(":memory:");
  cleanups.push(() => store.close());
  const plans = new PlanService({
    driver,
    store,
    classifier: safetyClassifier,
    safety: () => DEFAULT_SAFETY_CONFIG,
    approvalMode: () => "plan_with_checkpoints",
    snapshot: () => liveSnapshot(driver),
    parseProbe: parseProbeLine,
    idleTimeoutMs: 10000,
  });
  return { fake, driver, plans };
}

/** Approve, then answer every confirm prompt; record the prompts. */
async function runConfirmingAll(plans: PlanService, p: Plan): Promise<string[]> {
  const prompts: string[] = [];
  await plans.approve(p.id);
  for (;;) {
    await until(() => p.status !== "running");
    if (p.status === "paused" && p.pause?.kind === "confirm") {
      prompts.push(`${p.pause.step}:${p.pause.prompt}`);
      plans.continue(p.id);
      continue;
    }
    return prompts;
  }
}

describe("probing routines end-to-end (fake-z1 + real classifier + executor)", () => {
  it("refuses motion before homing", async () => {
    const { plans } = await setup({ z: -40 });
    const p = await plans.submit(probeZ({ maxDepth: 60 }), "ui");
    expect(p.status).toBe("rejected");
    expect(p.message).toMatch(/home/i);
  });

  it("Z probe: retract/XY auto, descents ask, captures top Z and zeroes G54", async () => {
    const { plans, driver } = await setup({ z: -40 });
    await driver.home("ui");
    await until(() => driver.homed === true && driver.lastStatus?.state === "Idle");
    const p = await plans.submit(probeZ({ x: -100, y: -100, rapidDown: 20, maxDepth: 40, feed: 300, zeroWcs: "G54" }), "ui");
    expect(p.status, p.message).toBe("proposed");
    const verdicts = p.steps.map((s) => `${s.description.split(" ")[0]}:${s.verdict.verdict}`);
    expect(verdicts[0]).toBe("Requirement::auto");
    expect(verdicts[1]).toBe("Retract:auto");
    expect(verdicts[2]).toBe("Move:auto");
    expect(verdicts[3]).toBe("Lower:confirm");
    expect(verdicts[4]).toBe("Probe:confirm");
    expect(p.steps.map((s) => s.gcode.join(";"))).toContain("G10 L20 P0 Z0");
    expect(p.steps.some((s) => s.gcode.some((g) => /G10 L20 P[1-9]/.test(g)))).toBe(false);
    const prompts = await runConfirmingAll(plans, p);
    expect(p.status, p.message).toBe("done");
    expect(prompts.some((q) => /20 mm/.test(q))).toBe(true);
    expect(p.results["topZ"]?.value).toBeCloseTo(-40, 1);
    expect(driver.lastStatus?.mpos.z).toBeCloseTo(-1, 1);
    const o = await driver.readOffsets("ui");
    expect(o.wcs.G54?.z).toBeCloseTo(-40, 1);
    expect(p.results["G54_z_readout"]?.value).toMatchObject({ z: expect.closeTo(0, 2) });
  });

  it("Z probe from here (Probe panel): no retract first, so the depth counts from where the probe is", async () => {
    const { plans, driver } = await setup({ z: -40 });
    await driver.home("ui");
    await until(() => driver.homed === true && driver.lastStatus?.state === "Idle");
    await driver.command("G53 G0 Z-30", "ui");
    await until(() => Math.abs((driver.lastStatus?.mpos.z ?? 0) + 30) < 0.01 && driver.lastStatus?.state === "Idle");
    const p = await plans.submit(probeZ({ fromHere: true, maxDepth: 15, feed: 300, zeroWcs: "G54" }), "ui");
    expect(p.status, p.message).toBe("proposed");
    // the first move is the probe itself: no retract to machine Z -1 before it
    const firstMove = p.steps.find((s) => s.gcode.some((g) => /G0|G38/.test(g)));
    expect(firstMove?.gcode.join(";")).toMatch(/^G38\.2 Z-15/);
    await runConfirmingAll(plans, p);
    expect(p.status, p.message).toBe("done");
    expect(p.results["topZ"]?.value).toBeCloseTo(-40, 1); // 10 mm below the start, inside the 15 mm
    const o = await driver.readOffsets("ui");
    expect(o.wcs.G54?.z).toBeCloseTo(-40, 1);
    // the same 15 mm from clearance would have stopped at machine Z -16, short of the stock
    const fromTop = probeZ({ maxDepth: 15 });
    expect(fromTop.steps[1]?.gcode.join(";")).toMatch(/G53 G0 Z-1/);
  });

  it("zeroing a setup WCS selects it first, then writes P0 (never a cumulative Pn store)", async () => {
    const { plans, driver, fake } = await setup({ z: -40 });
    await driver.home("ui");
    await until(() => driver.homed === true && driver.lastStatus?.state === "Idle");
    fake.wcs[0] = { x: 0, y: 0, z: -10, a: 0, b: 0 }; // G54 active and non-zero: a P2 store would be cumulative
    const p = await plans.submit(probeZ({ x: -100, y: -100, maxDepth: 60, feed: 600, zeroWcs: "G55" }), "ui");
    expect(p.status, p.message).toBe("proposed");
    await runConfirmingAll(plans, p);
    expect(p.status, p.message).toBe("done");
    expect(fake.wcs[1]!.z).toBeCloseTo(-40, 1); // G55 Z0 at the stock top, in machine terms
    expect(fake.wcs[0]!.z).toBe(-10); // G54 untouched
  });

  it("rejects a probe routine when the machine has not registered the probe (T1 active)", async () => {
    const { plans, driver } = await setup({ z: -40 }, 1);
    await driver.home("ui");
    await until(() => driver.homed === true && driver.lastStatus?.state === "Idle");
    const p = await plans.submit(probeZ({ maxDepth: 60 }), "ui");
    expect(p.status).toBe("rejected");
    expect(p.message).toMatch(/has not registered the probe: the active tool is T1/);
  });

  it("probe miss pauses with probe_failed", async () => {
    const { plans, driver } = await setup({});
    await driver.home("ui");
    await until(() => driver.homed === true && driver.lastStatus?.state === "Idle");
    const p = await plans.submit(probeZ({ maxDepth: 10, feed: 600 }), "ui");
    await plans.approve(p.id);
    await until(() => p.status === "paused");
    plans.continue(p.id); // confirm the probe
    await until(() => (p.status === "paused" && p.pause?.kind !== "confirm") || p.status === "failed");
    expect(p.pause?.kind).toBe("probe_failed");
    await plans.stop();
  });

  it("corner XY captures both faces", async () => {
    const { plans, driver } = await setup({ z: -40, xMin: -150, yMin: -150 });
    await driver.home("ui");
    await until(() => driver.homed === true && driver.lastStatus?.state === "Idle");
    const p = await plans.submit(cornerXY({ cornerX: -150, cornerY: -150, topZ: -40, feed: 600 }), "ui");
    expect(p.status, p.message).toBe("proposed");
    await runConfirmingAll(plans, p);
    expect(p.status, p.message).toBe("done");
    expect(p.results["leftX"]?.value).toBeCloseTo(-150, 1);
    expect(p.results["frontY"]?.value).toBeCloseTo(-150, 1);
  });
});
