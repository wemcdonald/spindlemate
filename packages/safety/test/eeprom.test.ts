import { describe, expect, it } from "vitest";
import { DEFAULT_SAFETY_CONFIG } from "@spindlemate/protocol";
import { classifyStep } from "../src/index.js";

const snap = { mpos: { x: -1, y: -1, z: -1 }, homed: true, activeWcs: "G54", wcsOffsets: {}, toolOffsetZ: 0, state: "Idle", tool: 1, probe: undefined };

describe("EEPROM-erasing commands", () => {
  it("blocks M498.2 (erases EEPROM) but not M498 (read)", () => {
    expect(classifyStep(snap, { description: "x", gcode: ["M498.2"] }, DEFAULT_SAFETY_CONFIG).verdict).toBe("blocked");
    expect(classifyStep(snap, { description: "x", gcode: ["M498"] }, DEFAULT_SAFETY_CONFIG).verdict).not.toBe("blocked");
  });
});

describe("hard denylist", () => {
  it("still blocks M498.2 and dfu with an empty configured denylist", () => {
    const cfg = { ...DEFAULT_SAFETY_CONFIG, denylist: [] };
    expect(classifyStep(snap, { description: "x", gcode: ["M498.2"] }, cfg).verdict).toBe("blocked");
    expect(classifyStep(snap, { description: "x", gcode: ["dfu"] }, cfg).verdict).toBe("blocked");
  });
});
