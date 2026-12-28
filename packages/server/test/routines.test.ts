import { describe, expect, it } from "vitest";
import { DEFAULT_SAFETY_CONFIG, type SafetySnapshot } from "@spindlemate/protocol";
import { classifyPlan } from "@spindlemate/safety";
import { buildRoutine, zeroSteps, type RoutineParams } from "../src/routines.js";
import { routineProblem } from "../src/projects/routineParams.js";

const ROUTINES: RoutineParams[] = [
  { routine: "probeZ", opts: { maxDepth: 30 } },
  { routine: "probeZ", opts: { x: -100, y: -100, maxDepth: 30, zeroWcs: "G54" } },
  { routine: "probeZ", opts: { maxDepth: 30, zeroWcs: "G57" } },
  { routine: "stockLength", opts: { maxDepth: 30, referenceZ: -90 } },
  { routine: "cornerXY", opts: { cornerX: -150, cornerY: -150, topZ: -40 } },
  { routine: "centerXY", opts: { kind: "boss", x: -100, y: -100, diameter: 32.42, topZ: -40 } },
  { routine: "centerXY", opts: { kind: "bore", x: -100, y: -100, diameter: 20, topZ: -40 } },
];

const snap = (over: Partial<SafetySnapshot> = {}): SafetySnapshot => ({
  mpos: { x: -1, y: -1, z: -1 },
  homed: true,
  activeWcs: "G54",
  wcsOffsets: { G54: { x: 0, y: 0, z: 0 }, G55: { x: 0, y: 0, z: 0 }, G56: { x: 0, y: 0, z: 0 }, G57: { x: 0, y: 0, z: 0 }, G58: { x: 0, y: 0, z: 0 }, G59: { x: 0, y: 0, z: 0 } },
  toolOffsetZ: 0,
  state: "Idle",
  tool: 9999,
  probe: { registered: true, alive: true },
  ...over,
});

describe("built-in routines", () => {
  it.each(ROUTINES.map((r) => [`${r.routine} ${JSON.stringify(r.opts)}`, r] as const))("%s: requirement first, only G10 L20 P0, never L2", (_n, r) => {
    const p = buildRoutine(r);
    expect(p.steps[0]!.description).toMatch(/^Requirement: the probe is registered/);
    expect(p.steps[0]!.gcode).toEqual(["M498"]);
    const lines = p.steps.flatMap((s) => s.gcode);
    expect(lines.filter((l) => /G10/.test(l)).every((l) => /^G10 L20 P0 /.test(l))).toBe(true);
    const c = classifyPlan(snap(), p.steps, DEFAULT_SAFETY_CONFIG);
    expect(c.verdict).not.toBe("blocked");
    expect(c.steps[0]!.verdict).toBe("auto");
  });

  it.each(ROUTINES.map((r) => [r.routine, r] as const))("%s is rejected while the probe is not registered", (_n, r) => {
    const c = classifyPlan(snap({ tool: 2, probe: { registered: false, alive: undefined } }), buildRoutine(r).steps, DEFAULT_SAFETY_CONFIG);
    expect(c.verdict).toBe("blocked");
    expect(c.steps.flatMap((s) => s.categories)).toContain("probe_not_ready");
  });

  it("centerXY: four touches, each from clearance with its own descent; no XY move below clearance", () => {
    const boss = buildRoutine({ routine: "centerXY", opts: { kind: "boss", x: -100, y: -80, diameter: 30, topZ: -40, depth: 4, standoff: 5 } });
    const probes = boss.steps.filter((s) => s.gcode.some((g) => g.startsWith("G38.2")));
    expect(probes.map((s) => [s.capture?.name, s.gcode[0]])).toEqual([
      ["xMinus", "G38.2 X10 F100"],
      ["xPlus", "G38.2 X-10 F100"],
      ["yMinus", "G38.2 Y10 F100"],
      ["yPlus", "G38.2 Y-10 F100"],
    ]);
    // boss: start 5 mm outside each edge
    expect(boss.steps.filter((s) => /G53 G0 X/.test(s.gcode[0]!)).map((s) => s.gcode[0])).toEqual([
      "G90 G53 G0 X-120 Y-80",
      "G90 G53 G0 X-80 Y-80",
      "G90 G53 G0 X-100 Y-100",
      "G90 G53 G0 X-100 Y-60",
    ]);
    expect(boss.steps.filter((s) => /G53 G0 Z-44$/.test(s.gcode[0]!))).toHaveLength(4);
    // the travels between sides happen at clearance (only the 2 mm back-offs are below it)
    const c = classifyPlan(snap(), boss.steps, DEFAULT_SAFETY_CONFIG);
    expect(c.verdict).not.toBe("blocked");
    const travels = boss.steps.flatMap((s, i) => (/G53 G0 X/.test(s.gcode[0]!) ? [c.steps[i]!] : []));
    expect(travels).toHaveLength(4);
    expect(travels.flatMap((v) => v.categories)).not.toContain("xy_below_clearance");
    // bore: start at the centre and probe out, up to radius + 3
    const bore = buildRoutine({ routine: "centerXY", opts: { kind: "bore", x: -100, y: -80, diameter: 20, topZ: -40 } });
    expect(bore.steps.filter((s) => s.gcode[0]!.startsWith("G38.2")).map((s) => s.gcode[0])).toEqual(["G38.2 X-13 F100", "G38.2 X13 F100", "G38.2 Y-13 F100", "G38.2 Y13 F100"]);
    expect(bore.summary).toMatch(/xPlus - xMinus \+ 2 × 1/);
    expect(() => buildRoutine({ routine: "centerXY", opts: { kind: "bore", x: 0, y: 0, diameter: 2, topZ: -40 } })).toThrow(/too small/);
  });

  it("routine names and setting names are checked (for saving a process)", () => {
    expect(routineProblem("probeBossCenter", { diameter: 32 })).toMatch(/"probeBossCenter" isn't a built-in probe routine. Use one of: probeZ, stockLength, cornerXY, rotaryRunout, centerXY/);
    expect(routineProblem("centerXY", { kind: "boss", x: 1, y: 2, diameter: 3, zeroWcs: "G55" })).toMatch(/centerXY has no setting "zeroWcs"/);
    expect(routineProblem("centerXY", { kind: "boss", x: "op10.x", diameter: 3 })).toBe("centerXY needs y, topZ.");
    expect(routineProblem("probeZ", { maxDepth: 10 })).toBeUndefined();
  });

  it("zeroing a setup WCS: select on its own step, P0, then verify the readout", () => {
    const s = zeroSteps("G56", { Z: 0 }, "at the top");
    expect(s.map((x) => x.gcode)).toEqual([["G56"], ["G10 L20 P0 Z0"], ["$#"]]);
    expect(s[2]!.capture).toEqual({ kind: "position", name: "G56_z_readout", frame: "work" });
    const c = classifyPlan(snap(), s, DEFAULT_SAFETY_CONFIG);
    expect(c.steps.map((x) => x.verdict)).toEqual(["auto", "confirm", "auto"]);
    expect(() => zeroSteps("G59.1", { Z: 0 }, "")).toThrow(/Unknown WCS/);
  });
});

describe("routinePlan zeroWcs", () => {
  const setup = { id: "setup2", name: "Setup 2", fixtureId: undefined, wcs: "G55" as const, stock: undefined, clearanceZ: undefined, model: undefined };
  const scope = () => undefined;
  const gcode = (p: { steps: { gcode: string[] }[] }) => p.steps.flatMap((s) => s.gcode);

  it('"wcs" zeroes the setup\'s own slot, which is what the process check assumes', async () => {
    const { routinePlan } = await import("../src/projects/runs.js");
    const p = routinePlan("probeZ", { maxDepth: 20, zeroWcs: "wcs" }, scope, setup);
    expect(gcode(p)).toContain("G55");
    expect(gcode(p)).toContain("G10 L20 P0 Z0");
  });

  it("a slot name in any case works; \"wcs\" with no setup says why", async () => {
    const { routinePlan } = await import("../src/projects/runs.js");
    expect(gcode(routinePlan("probeZ", { maxDepth: 20, zeroWcs: "g56" }, scope, setup))).toContain("G56");
    expect(() => routinePlan("probeZ", { maxDepth: 20, zeroWcs: "wcs" }, scope, undefined)).toThrow(/has no setup/);
  });
});
