import { describe, expect, it } from "vitest";
import type { PlanStep } from "@spindlemate/protocol";
import { handStops, stopsText } from "../src/components/copilot/handStops.ts";
import { PARK_FOR_MS, parkOffered } from "../src/components/job/park.ts";

const steps = (...list: { g: string[]; status?: PlanStep["status"] }[]): PlanStep[] =>
  list.map(({ g, status }, index) => ({ index, description: `step ${index + 1}`, gcode: g, status: status ?? "pending", output: [], verdict: { verdict: "auto", categories: [], reasons: [], predictedEnd: undefined } }) as PlanStep);

describe("where a plan stops for hands", () => {
  it("each tool change, in order, with what to fit", () => {
    const s = handStops(steps({ g: ["G53 G0 Z-1"] }, { g: ["M6 T9999"] }, { g: ["G38.2 Z-5"] }, { g: ["M6 T1"] }), 1);
    expect([...s.keys()]).toEqual([1, 3]);
    expect(s.get(3)).toBe("fit T1");
    expect(stopsText(s)).toMatch(/\(step 2\), then to fit T1 \(step 4\)\.$/);
  });
  it("not for the tool already in, or a step already done", () => {
    expect(handStops(steps({ g: ["M6 T1"] }), 1).size).toBe(0);
    expect(handStops(steps({ g: ["M6 T2"], status: "done" }), 1).size).toBe(0);
  });
  it("for a program stop", () => {
    expect(handStops(steps({ g: ["M0"] }), 1).get(0)).toBe("check and press Continue");
  });
});

describe("offering Park after a job", () => {
  const left = { endedAt: 1000, x: -100, y: -80 };
  it("while the head is where the job left it", () => {
    expect(parkOffered(left, { x: -100, y: -80.01 }, 5000)).toBe(true);
  });
  it("not once it has moved, or long after", () => {
    expect(parkOffered(left, { x: -5, y: -5 }, 5000)).toBe(false);
    expect(parkOffered(left, { x: -100, y: -80 }, 1000 + PARK_FOR_MS)).toBe(false);
  });
});
