import { describe, expect, it } from "vitest";
import { isReadOnlyCommand, parseOffsets, parseProbeLine } from "../src/index.js";

// Fixture formats: MakeraZ1Firmware ZProbe.cpp:599 and SimpleShell.cpp:1414-1481.
const DUMP = [
  "[G54:95.0000,40.0000,-23.6000,0.0000,0.0000]",
  "[G55:0.0000,0.0000,0.0000,0.0000,0.0000]",
  "[G56:0.0000,0.0000,0.0000,0.0000,0.0000]",
  "[G57:0.0000,0.0000,0.0000,0.0000,0.0000]",
  "[G58:0.0000,0.0000,0.0000,0.0000,0.0000]",
  "[G59:1.0000,2.0000,3.0000,4.0000,0.0000]",
  "[G59.1:0.0000,0.0000,0.0000,0.0000,0.0000]",
  "[G59.2:0.0000,0.0000,0.0000,0.0000,0.0000]",
  "[G59.3:0.0000,0.0000,0.0000,0.0000,0.0000]",
  "[G28:-1.0000,-1.0000,-1.0000]",
  "[G30:0.0000,0.0000,0.0000]",
  "[G92:0.0000,0.0000,0.0000,0.0000,0.0000]",
  "[TL0:1.5000]",
  "[PRB:-50.0000,-60.0000,-70.2500:1]",
  "ok",
];

describe("parseProbeLine", () => {
  it("parses triggered and untriggered results", () => {
    expect(parseProbeLine("[PRB:-12.345,-6.000,-30.125:1]")).toEqual({ x: -12.345, y: -6, z: -30.125, success: true });
    expect(parseProbeLine("[PRB:0.000,0.000,-100.000:0]\n")).toEqual({ x: 0, y: 0, z: -100, success: false });
  });
  it("rejects other lines", () => {
    expect(parseProbeLine("ok")).toBeUndefined();
    expect(parseProbeLine("[G54:1,2,3,4,5]")).toBeUndefined();
    expect(parseProbeLine("[PRB:a,b,c:1]")).toBeUndefined();
  });
});

describe("parseOffsets", () => {
  it("parses a full $# dump", () => {
    const o = parseOffsets(DUMP);
    expect(Object.keys(o.wcs)).toHaveLength(9);
    expect(o.wcs.G54).toEqual({ x: 95, y: 40, z: -23.6, a: 0, b: 0 });
    expect(o.wcs.G59).toEqual({ x: 1, y: 2, z: 3, a: 4, b: 0 });
    expect(o.g28).toEqual({ x: -1, y: -1, z: -1 });
    expect(o.g30).toEqual({ x: 0, y: 0, z: 0 });
    expect(o.g92?.x).toBe(0);
    expect(o.tlo).toBe(1.5);
    expect(o.prb).toEqual({ x: -50, y: -60, z: -70.25, success: true });
  });
  it("accepts verbose tool offset and ignores noise", () => {
    const o = parseOffsets(["[current WCS: G54]", "[Tool Offset:0.0000,0.0000,2.0000]", "garbage", "ok"]);
    expect(o.tlo).toBe(2);
    expect(o.wcs).toEqual({});
  });
});

describe("read-only allowlist additions", () => {
  it("allows pure reads and still refuses writes", () => {
    for (const ok of ["$#", "$G", "get wcs", "M114", "M114.2", "M119", "cat /sd/gcodes/a.nc", "cat /sd/gcodes/a.nc 400", "cat /sd/gcodes/a\x01b.nc 10 -e"]) expect(isReadOnlyCommand(ok)).toBe(true);
    // cat -d sleeps the shell first (to let an upload start): not a plain read
    for (const bad of ["$# X", "G10 L20 P1 Z0", "G38.2 Z-10", "M114 X1", "$X", "cat /sd/a.nc -d 10", "cat"]) expect(isReadOnlyCommand(bad)).toBe(false);
  });
});
