import { describe, expect, it } from "vitest";
import { entryPlunges, entryPlungeText } from "../src/entry.js";

const lines = (...l: string[]) => l.join("\n");

describe("entryPlunges", () => {
  it("Z before X Y right after M6 (the soldermask crash)", () => {
    const p = entryPlunges(lines("G21 G90 G17", "G54", "T2 M6", "S6000 M3", "G4 P1.5", "G0 Z5.000", "G0 X14.611 Y13.300", "G0 Z0.5"));
    expect(p).toEqual([{ line: 6, text: "G0 Z5.000", afterToolChange: true }]);
    expect(entryPlungeText(p[0]!)).toMatch(/^Line 6 \(G0 Z5.000\) lowers Z right after a tool change/);
  });

  it("at the start of a file too, and once per entry", () => {
    expect(entryPlunges(lines("G90", "G0 Z5", "G0 Z2", "G0 X1 Y1", "M6 T3", "G0 X0 Y0", "G0 Z1"))).toEqual([{ line: 2, text: "G0 Z5", afterToolChange: false }]);
  });

  it("safe entries: X Y first, a G53 lift, a relative lift, Z with X Y, probe and offset lines", () => {
    expect(entryPlunges(lines("M6 T1", "G53 G0 Z-1", "G0 X-47.3 Y-14", "G0 Z5"))).toEqual([]);
    expect(entryPlunges(lines("M6 T1", "G0 X58.96", "G0 Y0", "G0 Z5"))).toEqual([]);
    expect(entryPlunges(lines("G91", "G0 Z5", "G90", "G0 X1 Y1"))).toEqual([]);
    expect(entryPlunges(lines("M6 T1", "G0 X5 Z20", "G1 Z10 F200"))).toEqual([]);
    expect(entryPlunges(lines("G10 L20 P1 Z0", "G38.2 Z-5 F100", "G92 Z0", "G0 X0 Y0"))).toEqual([]);
  });

  it("a relative move down before X Y counts", () => {
    expect(entryPlunges(lines("G91", "G0 Z-3"))).toEqual([{ line: 2, text: "G0 Z-3", afterToolChange: false }]);
  });

  it("M61 or M60 isn't a tool change; comments are ignored", () => {
    expect(entryPlunges(lines("G0 X0 Y0", "M61 Q2", "(M6)", "; M6", "G0 Z5"))).toEqual([]);
  });
});
