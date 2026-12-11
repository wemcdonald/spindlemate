import { describe, expect, it } from "vitest";
import { run, simpleLimits, timeCurve, type MotionLimits } from "../src/index.js";

/** Round numbers so the expected times are easy to work out by hand. */
const LIMITS: MotionLimits = {
  seekRate: 1200,
  maxRate: { x: 1200, y: 1200, z: 300, a: 3600 },
  acceleration: 100,
  aAcceleration: 360,
  junctionDeviation: 0.01,
  plannerQueue: Infinity,
  spindleOnSec: 0,
  spindleOffSec: 0,
  toolChangeSec: 0,
};

const time = (text: string, limits: Partial<MotionLimits> = {}) => run(text, {}, { motion: { ...LIMITS, ...limits } }).estimatedSeconds;

describe("estimateTime", () => {
  it("accelerates and decelerates on a move (trapezoid)", () => {
    // 10 mm at 10 mm/s, 100 mm/s²: 0.1 s and 0.5 mm to speed up, the same to slow down, 9 mm cruising
    expect(time("G90 G1 X10 F600")).toBeCloseTo(0.1 + 0.1 + 0.9, 6);
  });

  it("a short move never reaches its feed (triangle)", () => {
    // 0.1 mm at 100 mm/s²: peak sqrt(100 * 0.1) mm/s, half the distance each way
    expect(time("G90 G1 X0.1 F600")).toBeCloseTo((2 * Math.sqrt(10)) / 100, 6);
  });

  it("slows a move so no axis passes its max rate", () => {
    // G0 Z10 at the seek rate would be 20 mm/s; Z is capped at 5 mm/s
    expect(time("G90 G0 Z10")).toBeCloseTo(10 / 5 + 5 / 100, 6);
    // diagonal XZ: Z's share of the speed is capped, so the whole move slows
    const diag = time("G90 G1 X10 Z10 F1200");
    expect(diag).toBeGreaterThan(Math.SQRT2 * 10 / 20);
  });

  it("keeps speed through a straight junction and slows at a corner", () => {
    const one = time("G90 G1 X20 F600");
    const two = time("G90 G1 X10 F600\nX20");
    const corner = time("G90 G1 X10 F600\nY10");
    expect(two).toBeCloseTo(one, 6);
    // 90° corner: sqrt(a * jd * s / (1 - s)) with s = sin 45°, about 1.55 mm/s
    const vj = Math.sqrt((100 * 0.01 * Math.SQRT1_2) / (1 - Math.SQRT1_2));
    const slowing = (10 - vj) / 100; // to and from the corner speed, each side
    const covered = (100 - vj * vj) / 200;
    expect(corner).toBeCloseTo(one + 2 * (slowing - covered / 10), 6);
  });

  it("a short lookahead slows many tiny segments", () => {
    const text = "G90 G1 F1200\n" + Array.from({ length: 200 }, (_, i) => `X${((i + 1) * 0.05).toFixed(2)}`).join("\n");
    const far = time(text);
    const near = time(text, { plannerQueue: 4 });
    expect(far).toBeCloseTo(10 / 20 + 20 / 100, 3);
    expect(near).toBeGreaterThan(far * 2);
  });

  it("adds tool changes, spindle start and stop, and dwells", () => {
    const base = time("G90 G1 X10 F600");
    const t = time("T1 M6\nM3 S10000\nG4 P2\nG90 G1 X10 F600\nM5", { toolChangeSec: 30, spindleOnSec: 8, spindleOffSec: 4 });
    expect(t).toBeCloseTo(base + 30 + 8 + 2 + 4, 6);
  });

  it("the simple limits are length over feed", () => {
    expect(run("G90 G1 X10 F600\nY10", {}, { motion: simpleLimits(3000) }).estimatedSeconds).toBeCloseTo(2, 9);
  });
});

describe("timeAtLine and timeCurve", () => {
  it("times each line, ending at the total", () => {
    const r = run("G90 G1 X10 F600\n(comment)\nX20\n", {}, { motion: LIMITS });
    expect(r.timeAtLine.length).toBe(4);
    expect(r.timeAtLine[0]).toBe(0);
    expect(r.timeAtLine[2]).toBe(r.timeAtLine[1]);
    expect(r.timeAtLine[3]).toBeCloseTo(r.estimatedSeconds, 9);
    for (let i = 1; i < r.timeAtLine.length; i++) expect(r.timeAtLine[i]!).toBeGreaterThanOrEqual(r.timeAtLine[i - 1]!);
  });

  it("thins the curve to about max points, from [0, 0] to [last line, total]", () => {
    const text = "G90 G1 F600\n" + Array.from({ length: 5000 }, (_, i) => `X${i % 2 ? 0 : 5}`).join("\n");
    const r = run(text, {}, { motion: LIMITS });
    const c = timeCurve({ seconds: r.estimatedSeconds, atLine: r.timeAtLine }, 50);
    expect(c[0]).toEqual([0, 0]);
    expect(c.at(-1)![0]).toBe(5001);
    expect(c.at(-1)![1]).toBeCloseTo(r.estimatedSeconds, 1);
    expect(c.length).toBeLessThanOrEqual(102);
    expect(c.length).toBeGreaterThan(40);
  });
});
