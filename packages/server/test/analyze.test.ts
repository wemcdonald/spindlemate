import { describe, expect, it } from "vitest";
import { analyzeGcode } from "../src/analyze.js";

describe("analyzeGcode", () => {
  it("summarizes a small job", () => {
    const s = analyzeGcode(["G21 G90 G54", "M6 T2", "M3 S10000", "G0 Z5", "G0 X0 Y0", "G1 Z-1 F300", "G1 X10 Y20 F800", "G0 Z5", "M5", "M30"].join("\n"));
    expect(s?.tools).toEqual([2]);
    expect(s?.spindleMax).toBe(10000);
    expect(s?.bounds?.max).toEqual({ x: 10, y: 20, z: 5 });
    expect(s?.bounds?.min.z).toBe(-1);
    expect(s?.wcs).toContain("G54");
    expect(s?.estimatedSec).toBeGreaterThan(0);
  });
});
