import { describe, expect, it } from "vitest";
import { applyLevelingLine, checkLevelingSpec, emptyGrid, levelingCommand, levelingMaxDelta, parseLevelingCommand, parseLevelingLine, parseStatus, type LevelingGrid } from "../src/index.js";

describe("levelingCommand", () => {
  it("builds Studio's M495 with the grid, back to the corner at clearance", () => {
    expect(levelingCommand({ x: 1.23456, y: -0, width: 80, depth: 60.5 }, { xPoints: 5, yPoints: 4, height: 5, zeroZ: false })).toBe("M495 X1.235 Y0 A80 B60.5 I5 J4 H5 P1");
    expect(levelingCommand({ x: 0, y: 0, width: 10, depth: 10 }, { xPoints: 2, yPoints: 2, height: 3, zeroZ: true })).toBe("M495 X0 Y0 O0 F0 A10 B10 I2 J2 H3 P1");
  });

  it("parses its own line back, with or without buffer", () => {
    const line = levelingCommand({ x: 2, y: 3, width: 40, depth: 30 }, { xPoints: 3, yPoints: 3, height: 4, zeroZ: true });
    expect(parseLevelingCommand(`buffer ${line}`)).toEqual({ area: { x: 2, y: 3, width: 40, depth: 30 }, spec: { xPoints: 3, yPoints: 3, height: 4 }, zeroZ: true });
    expect(parseLevelingCommand("M495 X0 Y0")).toBeUndefined();
    expect(parseLevelingCommand("M495.3 H5 D3")).toBeUndefined();
    expect(parseLevelingCommand("M4950 X0 Y0 A1 B1 I2 J2 H1")).toBeUndefined();
  });
});

describe("checkLevelingSpec", () => {
  const area = { x: 0, y: 0, width: 50, depth: 50 };
  it("accepts a sane grid", () => expect(() => checkLevelingSpec(area, { xPoints: 5, yPoints: 5, height: 5 }, 49)).not.toThrow());
  it("refuses what the firmware would", () => {
    expect(() => checkLevelingSpec(area, { xPoints: 8, yPoints: 7, height: 5 }, 49)).toThrow(/56 points/);
    expect(() => checkLevelingSpec(area, { xPoints: 1, yPoints: 5, height: 5 }, 49)).toThrow(/at least 2/);
    expect(() => checkLevelingSpec({ ...area, width: 0.5 }, { xPoints: 2, yPoints: 2, height: 5 }, 49)).toThrow(/at least 1 mm/);
    expect(() => checkLevelingSpec(area, { xPoints: 2, yPoints: 2, height: 0 }, 49)).toThrow(/height/);
  });
});

describe("firmware leveling replies", () => {
  // Lines as CartGridStrategy.cpp / ATCHandler.cpp print them.
  const LINES = [
    "Auto leveling, grid: 2 * 2 height: 5.00",
    "Rectangular Grid Probe...",
    "Leveling start, offset by XY",
    "Probe start ht: 5.000 mm, start MCS x,y: -200.000,-150.000, rectangular bed width,height in mm: 80.000,60.000, grid size: 2x2",
    "probe at 0,0 is 0.000 mm",
    "DEBUG: X-200.000, Y-150.000, Z0.000",
    "DEBUG: X-120.000, Y-150.000, Z0.050",
    "DEBUG: X-120.000, Y-90.000, Z-0.120",
    "DEBUG: X-200.000, Y-90.000, Z0.010",
    "0.0000 0.0500",
    "0.0100 -0.1200",
    "Max deviation from zero: 0.120",
    "Max deviation between highest and lowest: 0.170",
    "Probe completed.",
  ];

  it("folds into a grid", () => {
    let g: LevelingGrid = emptyGrid(1);
    for (const l of LINES) {
      const p = parseLevelingLine(l);
      if (p) g = applyLevelingLine(g, p, 2);
    }
    expect(g.status).toBe("done");
    expect(g.finishedAt).toBe(2);
    expect([g.xPoints, g.yPoints, g.height]).toEqual([2, 2, 5]);
    expect(g.startMachine).toEqual({ x: -200, y: -150 });
    expect(g.size).toEqual({ width: 80, depth: 60 });
    expect(g.samples).toHaveLength(4);
    expect(g.samples[2]).toEqual({ x: -120, y: -90, z: -0.12 });
    expect(g.range).toBe(0.17);
    expect(g.maxFromStart).toBe(0.12);
  });

  it("failures and clears", () => {
    expect(parseLevelingLine("Probe failed to complete, check the initial probe height and/or initial_height settings")).toMatchObject({ kind: "failed" });
    expect(parseLevelingLine("Grid size (8 x 8 = 64) bigger than configured (7 x 7 = 49). Change configuration.")).toMatchObject({ kind: "failed" });
    expect(parseLevelingLine("grid cleared and disabled")).toEqual({ kind: "cleared" });
    expect(parseLevelingLine("ok")).toBeUndefined();
  });

  it("status O: is the max delta while leveling is on", () => {
    expect(levelingMaxDelta(parseStatus("<Idle|MPos:0,0,0|WPos:0,0,0|O:0.170>"))).toBe(0.17);
    expect(levelingMaxDelta(parseStatus("<Idle|MPos:0,0,0|WPos:0,0,0>"))).toBeUndefined();
  });
});
