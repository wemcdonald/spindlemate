import { describe, expect, it } from "vitest";
import { DEFAULT_SAFETY_CONFIG, type SafetySnapshot } from "@mc/protocol";
import { classifyPlan } from "@mc/safety";
import { buildRoutine, zeroSteps, type RoutineParams } from "../src/routines.js";

const ROUTINES: RoutineParams[] = [
  { routine: "probeZ", opts: { maxDepth: 30 } },
  { routine: "probeZ", opts: { x: -100, y: -100, maxDepth: 30, zeroWcs: "G54" } },
  { routine: "probeZ", opts: { maxDepth: 30, zeroWcs: "G57" } },
  { routine: "stockLength", opts: { maxDepth: 30, referenceZ: -90 } },
  { routine: "cornerXY", opts: { cornerX: -150, cornerY: -150, topZ: -40 } },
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

  it("zeroing a setup WCS: select on its own step, P0, then verify the readout", () => {
    const s = zeroSteps("G56", { Z: 0 }, "at the top");
    expect(s.map((x) => x.gcode)).toEqual([["G56"], ["G10 L20 P0 Z0"], ["$#"]]);
    expect(s[2]!.capture).toEqual({ kind: "position", name: "G56_z_readout", frame: "work" });
    const c = classifyPlan(snap(), s, DEFAULT_SAFETY_CONFIG);
    expect(c.steps.map((x) => x.verdict)).toEqual(["auto", "confirm", "auto"]);
    expect(() => zeroSteps("G59.1", { Z: 0 }, "")).toThrow(/Unknown WCS/);
  });
});
