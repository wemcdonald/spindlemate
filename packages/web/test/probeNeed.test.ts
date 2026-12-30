import { describe, expect, it } from "vitest";
import type { PlanStep, ProbeState } from "@spindlemate/protocol";
import { probeNeed as need } from "../src/components/copilot/probeNeed.ts";

const steps = (...list: { g: string[]; status?: PlanStep["status"] }[]): PlanStep[] =>
  list.map(({ g, status }, index) => ({
    index,
    description: `step ${index + 1}`,
    gcode: g,
    status: status ?? "pending",
    output: [],
    verdict: { verdict: "confirm", categories: g.some((l) => /G38|M495/.test(l)) ? ["probe"] : [], reasons: [], predictedEnd: undefined },
  }) as PlanStep);
const state = (registered: boolean, alive?: boolean): ProbeState => ({ registered, which: registered ? "3d" : undefined, alive, checkedAt: undefined, message: undefined });

const probeNeed = (list: PlanStep[], tool: number | undefined, probe: ProbeState, requireCheck = true) => need(list, tool, probe, requireCheck);

const RAISE = { g: ["G53 G0 Z-1"] };
const PROBE = { g: ["G38.2 Z-20 F80"] };
const LOAD = { g: ["M6 T9999"] };

describe("does a plan have its probe", () => {
  it("a cutter is in and nothing loads the probe: no", () => {
    expect(probeNeed(steps(RAISE, PROBE), 1, state(false))).toEqual({ ok: false, loadedBy: undefined, failedCheckAllowed: false, why: "T1 in spindle, probe T9999 needed" });
  });
  it.each(["M6 T9999", "T9999 M6", "m6t9999", "M06 T0", "M493.2 T9999"])("an earlier step loads it with %s: yes", (line) => {
    expect(probeNeed(steps(RAISE, { g: [line] }, PROBE), 1, state(false))).toEqual({ ok: true, loadedBy: 1, failedCheckAllowed: false, why: undefined });
  });
  it("the same step loads it first: yes; after the touch: no", () => {
    expect(probeNeed(steps({ g: ["M6 T9999", "G53 G0 Z-1", "G38.2 Z-5"] }), 1, state(false))?.ok).toBe(true);
    expect(probeNeed(steps({ g: ["G38.2 Z-5", "M6 T9999"] }), 1, state(false))?.ok).toBe(false);
  });
  it("loading it after the probing step, only selecting it, or a comment doesn't count", () => {
    expect(probeNeed(steps(PROBE, LOAD), 1, state(false))?.ok).toBe(false);
    expect(probeNeed(steps({ g: ["T9999"] }, PROBE), 1, state(false))?.ok).toBe(false);
    expect(probeNeed(steps({ g: ["(M6 T9999)"] }, PROBE), 1, state(false))?.ok).toBe(false);
  });
  it("a cutter loaded between the probe and the probing step: no", () => {
    expect(probeNeed(steps(LOAD, { g: ["M6 T2"] }, PROBE), 1, state(false))).toMatchObject({ ok: false, why: "T2 in spindle, probe T9999 needed" });
    expect(probeNeed(steps({ g: ["M6 T2"] }, PROBE), 9999, state(true, true))?.ok).toBe(false);
  });
  it("a failed signal check stays failed unless the plan changes the tool", () => {
    expect(probeNeed(steps(PROBE), 9999, state(true, false))).toMatchObject({ ok: false, why: "probe signal check failed" });
    expect(probeNeed(steps(LOAD, PROBE), 9999, state(true, false))?.ok).toBe(false);
    expect(probeNeed(steps({ g: ["M6 T0"] }, PROBE), 9999, state(true, false))?.ok).toBe(true);
  });
  it("a failed signal check is allowed when the setting says so, but a missing probe never is", () => {
    expect(probeNeed(steps(PROBE), 9999, state(true, false), false)).toEqual({ ok: true, loadedBy: undefined, failedCheckAllowed: true, why: undefined });
    expect(probeNeed(steps(PROBE), 9999, state(true, true), false)?.failedCheckAllowed).toBe(false);
    expect(probeNeed(steps(PROBE), 1, state(false, false), false)).toMatchObject({ ok: false, failedCheckAllowed: false });
  });
  it("auto-leveling asks for the probe itself", () => {
    const level = { g: ["M495 X0 Y0 A50 B50 I3 J3 H2 P1"] };
    expect(probeNeed(steps(level), 1, state(false))).toEqual({ ok: true, loadedBy: 0, failedCheckAllowed: false, why: undefined });
    expect(probeNeed(steps(level), 9999, state(true, false))?.ok).toBe(false);
  });
  it("while running, finished steps don't count; nothing left to probe needs nothing", () => {
    expect(probeNeed(steps({ ...LOAD, status: "done" }, PROBE), 1, state(false))?.ok).toBe(false);
    expect(probeNeed(steps({ ...LOAD, status: "done" }, PROBE), 9999, state(true))).toMatchObject({ ok: true, loadedBy: undefined });
    expect(probeNeed(steps({ ...PROBE, status: "done" }, { g: ["M6 T1"] }), 1, state(false))).toBeUndefined();
  });
});
