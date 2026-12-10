import { describe, expect, it } from "vitest";
import { isReadOnlyCommand, parseActiveWcs, parseM498, parseM498Line, parseProbeCheck, probeKindOf } from "../src/index.js";

// Fixture built from the printf formats in MakeraZ1Firmware ATCHandler.cpp:2746-2750 (note the
// firmware's "EEPRROM" spelling). Values from the 2026-11-29 session: T1, TLO 10.569, G54 Z -47.275.
const M498 = [
  "EEPRROM Data: TOOL:1",
  "EEPRROM Data: TLO:10.569",
  "EEPRROM Data: TOOLMZ:-62.431",
  "EEPRROM Data: REFMZ:-73.000",
  "EEPRROM Data: G54: -95.000, -40.000, -47.275",
  "ok",
];

describe("parseM498", () => {
  it("parses the firmware's five lines", () => {
    expect(parseM498(M498)).toEqual({ tool: 1, tlo: 10.569, toolMz: -62.431, refMz: -73, g54: { x: -95, y: -40, z: -47.275 } });
  });
  it("leaves missing fields undefined", () => {
    expect(parseM498(["EEPRROM Data: TOOL:9999", "ok"])).toEqual({ tool: 9999, tlo: undefined, toolMz: undefined, refMz: undefined, g54: undefined });
    expect(parseM498([])).toEqual({ tool: undefined, tlo: undefined, toolMz: undefined, refMz: undefined, g54: undefined });
  });
  it.each([
    ["EEPROM Data: TLO:0.000", { tlo: 0 }],
    ["EEPRROM Data: TOOL:-1", { tool: -1 }],
    ["  EEPRROM Data: REFMZ:-76.980\r", { refMz: -76.98 }],
    ["EEPRROM Data: TLO:nan", undefined],
    ["[TL0:1.5000]", undefined],
    ["ok", undefined],
  ])("line %j", (line, want) => expect(parseM498Line(line)).toEqual(want));
});

describe("parseProbeCheck (M492.3)", () => {
  it.each([
    [["ok"], { alive: true, message: undefined }],
    [["ERROR: Probe dead or not set, please charge or set first!", "ok"], { alive: false, message: "ERROR: Probe dead or not set, please charge or set first!" }],
    [["ERROR: Wireless probe dead or not set, please charge or set first!"], { alive: false, message: "ERROR: Wireless probe dead or not set, please charge or set first!" }],
    [["error:Unsupported command - M492.3"], { alive: undefined, message: "error:Unsupported command - M492.3" }],
    [[], { alive: undefined, message: undefined }],
  ])("%j", (lines, want) => expect(parseProbeCheck(lines)).toEqual(want));
});

describe("parseActiveWcs", () => {
  it.each([
    [["[G0 G54 G17 G21 G90 G94 M0 M5 M9 T1 F2000 S0]"], "G54"],
    [["[GC:G1 G56 G17]"], "G56"],
    [["[G0 G59.2 G17]"], "G59.2"],
    [["ok"], undefined],
  ])("%j -> %s", (lines, want) => expect(parseActiveWcs(lines)).toBe(want));
});

describe("tool-table reads in read-only mode", () => {
  it.each([
    ["M498", true],
    ["m498", true],
    ["M498.1", true],
    ["M498.2", false], // erases EEPROM data (ATCHandler.cpp:2751-2753)
    ["M492.3", false], // halts the machine on failure
    ["M493.2 T9999", false],
    ["M491", false],
  ])("%s -> %s", (line, ok) => expect(isReadOnlyCommand(line)).toBe(ok));
});

describe("probeKindOf", () => {
  it.each([
    [9999, "3d"],
    [0, "wired"],
    [1, undefined],
    [-1, undefined],
    [undefined, undefined],
  ] as const)("T%s", (t, want) => expect(probeKindOf(t)).toBe(want));
});
