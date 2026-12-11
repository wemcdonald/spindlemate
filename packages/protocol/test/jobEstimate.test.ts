import { describe, expect, it } from "vitest";
import { jobSecondsLeft, jobTimeLeft, timeAtLine, type JobEstimate } from "../src/index.js";

const est: JobEstimate = { totalSec: 100, curve: [[0, 0], [10, 20], [50, 90], [60, 100]] };

describe("job time left", () => {
  it("interpolates the curve between points and clamps at the ends", () => {
    expect(timeAtLine(est.curve, 0)).toBe(0);
    expect(timeAtLine(est.curve, 5)).toBe(10);
    expect(timeAtLine(est.curve, 30)).toBe(55);
    expect(timeAtLine(est.curve, 60)).toBe(100);
    expect(timeAtLine(est.curve, 999)).toBe(100);
    expect(timeAtLine([], 5)).toBe(0);
  });

  it("uses the estimate at the current line, else the pace so far", () => {
    expect(jobSecondsLeft(est, 30)).toBe(45);
    expect(jobTimeLeft(est, { lines: 50, percent: 20, elapsedSec: 500 })).toBe(10);
    expect(jobTimeLeft(undefined, { lines: 50, percent: 20, elapsedSec: 60 })).toBe(240);
    expect(jobTimeLeft(undefined, { lines: 0, percent: 0, elapsedSec: 3 })).toBeUndefined();
    expect(jobTimeLeft(est, undefined)).toBeUndefined();
  });
});
