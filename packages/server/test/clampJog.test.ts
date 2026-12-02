import { describe, expect, it } from "vitest";
import { DEFAULT_SAFETY_CONFIG } from "@mc/protocol";
import { clampJog } from "../src/jogLimits.js";

const travel = DEFAULT_SAFETY_CONFIG.travel; // X/Y [-206,-1], Z [-102,-1]

describe("clampJog", () => {
  it("passes a step that stays inside travel", () => {
    expect(clampJog("y", -1, { x: -10, y: -10, z: -10 }, travel)).toBe(-1);
  });
  it("refuses a step past the limit from home (the Y+1 alarm 10 case)", () => {
    expect(clampJog("y", 1, { x: -1, y: -1, z: -1 }, travel)).toBe(0);
  });
  it("shortens a step that would cross the limit", () => {
    expect(clampJog("x", 10, { x: -5, y: -10, z: -10 }, travel)).toBeCloseTo(3.999, 3);
    expect(clampJog("z", -10, { x: -5, y: -10, z: -95 }, travel)).toBeCloseTo(-6.999, 3);
  });
  it("lets a step move back in from outside the envelope", () => {
    expect(clampJog("y", -1, { x: -10, y: -0.5, z: -10 }, travel)).toBe(-1);
  });
  it("passes through when position or travel is unknown, and for rotary axes", () => {
    expect(clampJog("y", 1, undefined, travel)).toBe(1);
    expect(clampJog("x", 1, { x: -1, y: -1, z: -1 }, undefined)).toBe(1);
    expect(clampJog("a", 90, { x: -1, y: -1, z: -1 }, travel)).toBe(90);
  });
});

describe("clampJog never lengthens a move", () => {
  it("a small inward step from outside the envelope stays small", () => {
    expect(clampJog("y", -0.1, { x: -10, y: -0.5, z: -10 }, travel)).toBeCloseTo(-0.1, 3);
  });
  it("outward from outside the envelope is refused", () => {
    expect(clampJog("y", 0.1, { x: -10, y: -0.5, z: -10 }, travel)).toBe(0);
  });
});
