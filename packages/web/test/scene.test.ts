import { describe, expect, it } from "vitest";
import { DEFAULT_SAFETY_CONFIG, type Plan, type PlanStep } from "@spindlemate/protocol";
import { buildScene, placeToolpath, playedSplit, type BedInput } from "../src/bed/scene.ts";

function step(index: number, gcode: string[], verdict: "auto" | "confirm" | "blocked" = "auto"): PlanStep {
  return {
    index,
    description: `step ${index}`,
    gcode,
    verdict: { verdict, categories: [], reasons: [], predictedEnd: undefined },
    status: "pending",
    output: [],
    captured: undefined,
    error: undefined,
    startedAt: undefined,
    finishedAt: undefined,
  };
}

function plan(steps: PlanStep[], status: Plan["status"] = "proposed"): Plan {
  return {
    id: "p1",
    source: "ui",
    conversationId: undefined,
    title: "t",
    summary: "",
    mode: "per_step",
    status,
    steps,
    current: undefined,
    pause: undefined,
    results: {},
    createdAt: 1,
    updatedAt: 1,
    message: undefined,
  };
}

const base: BedInput = {
  travel: DEFAULT_SAFETY_CONFIG.travel,
  clearanceZ: -1,
  mpos: { x: -10, y: -13, z: -3 },
  wpos: { x: 150, y: 110, z: 30 },
  tool: 1,
  tlo: 10,
  wcsOffsets: {},
  activeWcs: undefined,
  stock: undefined,
  probeHits: [],
  plans: [],
  toolpath: undefined,
  rotary: undefined,
  model: undefined,
};

describe("bed scene", () => {
  it("derives the active origin from mpos - wpos when no $# reading exists", () => {
    const s = buildScene(base);
    expect(s.origins).toHaveLength(1);
    expect(s.origins[0]).toMatchObject({ name: "G54", active: true, derived: true, pos: { x: -160, y: -123, z: -33 } });
    expect(s.tool?.pos).toEqual(base.mpos);
  });

  it("uses $# offsets and skips untouched slots", () => {
    const zero = { x: 0, y: 0, z: 0, a: 0, b: 0 };
    const s = buildScene({ ...base, activeWcs: "G55", wcsOffsets: { G54: { ...zero, x: -100, y: -100, z: -50 }, G55: { ...zero, x: -50, y: -60, z: -40 }, G56: zero } });
    expect(s.origins.map((o) => o.name)).toEqual(["G54", "G55"]);
    expect(s.origins.find((o) => o.active)).toMatchObject({ name: "G55", derived: false, pos: { x: -50, y: -60, z: -30 } });
  });

  it("runs plan G-code from the live position, tags moves by step and flags travel violations", () => {
    const p = plan([step(0, ["G53 G0 Z-1"]), step(1, ["G53 G0 X-100 Y-100"]), step(2, ["G38.2 Z-30 F100"], "confirm"), step(3, ["G53 G0 X-250"])]);
    const s = buildScene({ ...base, plans: [p] });
    const byStep = (i: number) => s.planMoves.filter((m) => m.step === i);
    expect(byStep(0)[0]?.points).toEqual([{ x: -10, y: -13, z: -3 }, { x: -10, y: -13, z: -1 }]);
    expect(byStep(1)[0]?.points[1]).toEqual({ x: -100, y: -100, z: -1 });
    expect(byStep(2)[0]).toMatchObject({ kind: "probe", verdict: "confirm" });
    expect(byStep(2)[0]?.points[1]?.z).toBeCloseTo(-31);
    expect(byStep(3)[0]?.out).toBe(true);
    expect(s.violations.plan).toBe(1);
    expect(s.zMarks.some((m) => m.label === "probe" && Math.abs(m.z + 31) < 1e-6)).toBe(true);
  });

  it("ignores finished plans and done steps of a running plan", () => {
    const done = { ...plan([step(0, ["G53 G0 Z-1"])], "done"), id: "p0" };
    const running = plan([{ ...step(0, ["G53 G0 Z-1"]), status: "done" }, step(1, ["G53 G0 X-50"])], "running");
    running.current = 1;
    const s = buildScene({ ...base, plans: [done, running] });
    expect(s.planMoves.map((m) => m.step)).toEqual([1]);
  });

  it("infers stock only from contacts that spread in X and Y", () => {
    const one = buildScene({ ...base, probeHits: [{ x: -100, y: -100, z: -40, at: 1 }] });
    expect(one.stock).toBeUndefined();
    expect(one.probes).toHaveLength(1);
    const three = buildScene({
      ...base,
      probeHits: [
        { x: -150, y: -140, z: -41, at: 1 },
        { x: -80, y: -140, z: -40, at: 2 },
        { x: -80, y: -90, z: -40.5, at: 3 },
      ],
    });
    expect(three.stock).toMatchObject({ inferred: true, bottomKnown: false, model: { kind: "box", min: { x: -150, y: -140 }, max: { x: -80, y: -90, z: -40 } } });
  });

  it("places a work-coordinate toolpath at the active origin and counts out-of-travel segments", () => {
    const tp = { positions: new Float32Array([0, 0, 0, 10, 0, 0, 10, 0, 0, 200, 0, 0]), kinds: new Uint8Array([1, 1]), lines: new Uint32Array([1, 2]), angles: undefined };
    const placed = placeToolpath(tp, { x: -160, y: -123, z: -33 }, DEFAULT_SAFETY_CONFIG.travel);
    expect(Array.from(placed.positions.slice(0, 3))).toEqual([-160, -123, -33]);
    expect(placed.outSegments).toBe(1);
    expect(Array.from(placed.outIndex)).toEqual([1]);
    expect(playedSplit(tp.lines, 1)).toBe(1);
    expect(playedSplit(tp.lines, undefined)).toBe(0);
  });
});
