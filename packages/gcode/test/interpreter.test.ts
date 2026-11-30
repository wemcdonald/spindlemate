import { describe, expect, it } from "vitest";
import {
  AXIS_BIT,
  Interpreter,
  maskAxes,
  type InitialState,
  type InterpreterOptions,
  type Move,
  type StepResult,
  type Vec4,
} from "../src/index.js";

const OFF: InitialState = { mpos: { x: 0, y: 0, z: 0 }, wcsOffsets: { G54: { x: -100, y: -50, z: -20 }, G55: { x: -10, y: -5, z: -2 } } };

function seq(lines: string[], init: InitialState = {}, opts: InterpreterOptions = {}) {
  const it = new Interpreter(init, opts);
  const results: StepResult[] = lines.map((l) => it.step(l));
  const moves: Move[] = results.flatMap((r) => r.moves);
  return { it, results, moves, last: results[results.length - 1]!, warnings: results.flatMap((r) => r.warnings) };
}

function close(actual: Vec4, expected: Partial<Vec4>, digits = 6): void {
  for (const k of Object.keys(expected) as (keyof Vec4)[]) {
    expect(actual[k], `axis ${k}`).toBeCloseTo(expected[k]!, digits);
  }
}

interface PosCase {
  name: string;
  init?: InitialState;
  opts?: InterpreterOptions;
  lines: string[];
  mpos: Partial<Vec4>;
  uncertainLast?: boolean;
  unsupported?: boolean;
}

const posCases: PosCase[] = [
  { name: "absolute G0 in G54", init: OFF, lines: ["G0 X10 Y5"], mpos: { x: -90, y: -45, z: 0 } },
  { name: "absolute Z only keeps XY", init: OFF, lines: ["G0 Z1"], mpos: { x: 0, y: 0, z: -19 } },
  { name: "relative G91", init: OFF, lines: ["G91", "G0 X10", "X5 Y-2"], mpos: { x: 15, y: -2, z: 0 } },
  { name: "G91 then G90", init: OFF, lines: ["G91 G0 X10", "G90 G0 X1"], mpos: { x: -99 } },
  { name: "inch absolute", init: OFF, lines: ["G20 G0 X1 Y-1"], mpos: { x: -74.6, y: -75.4 } },
  { name: "inch relative", init: OFF, lines: ["G20 G91 G1 X1 Z-0.5 F10"], mpos: { x: 25.4, z: -12.7 } },
  { name: "G21 back to mm", init: OFF, lines: ["G20", "G21 G0 X1"], mpos: { x: -99 } },
  { name: "A axis is degrees, not inch-scaled", init: OFF, lines: ["G20 G0 A90"], mpos: { a: 90 } },
  { name: "A relative", init: { mpos: { a: 10 } }, lines: ["G91 G0 A-30"], mpos: { a: -20 } },
  { name: "G53 absolute machine", init: OFF, lines: ["G53 G0 X-10 Z-3"], mpos: { x: -10, y: 0, z: -3 } },
  { name: "G53 is non-modal", init: OFF, lines: ["G53 G0 X-10", "G0 X0"], mpos: { x: -100 } },
  { name: "G53 with modal G1", init: OFF, lines: ["G1 F100", "G53 X-7"], mpos: { x: -7 } },
  { name: "G53 in G91 -> absolute machine, uncertain", init: OFF, lines: ["G91", "G53 G0 Z-5"], mpos: { z: -5 }, uncertainLast: true, unsupported: true },
  { name: "WCS switch G55", init: OFF, lines: ["G55 G0 X0 Y0 Z0"], mpos: { x: -10, y: -5, z: -2 } },
  { name: "WCS switch back to G54", init: OFF, lines: ["G55 G0 X0", "G54 X0"], mpos: { x: -100 } },
  { name: "G10 L2 P1 sets G54", init: OFF, lines: ["G10 L2 P1 X-12 Y-13", "G0 X0 Y0"], mpos: { x: -12, y: -13 } },
  { name: "G10 L2 P0 = active (G55)", init: OFF, lines: ["G55", "G10 L2 P0 X-1", "G0 X0"], mpos: { x: -1 } },
  { name: "G10 L2 inch", init: OFF, lines: ["G20 G10 L2 P1 X1", "G21 G0 X0"], mpos: { x: 25.4 } },
  { name: "G10 L2 ignores G91", init: OFF, lines: ["G91 G10 L2 P1 X-3", "G90 G0 X0"], mpos: { x: -3 } },
  { name: "G10 L20 P0 zeros current", init: { mpos: { x: -30, y: -40, z: -5 } }, lines: ["G10 L20 P0 X0 Y0", "G0 X5 Y5"], mpos: { x: -25, y: -35 } },
  { name: "G10 L20 with value", init: { mpos: { x: -30 } }, lines: ["G10 L20 P1 X10", "G0 X0"], mpos: { x: -40 } },
  { name: "G10 L20 P2 does not touch G54", init: { mpos: { x: -30 } }, lines: ["G10 L20 P2 X10", "G0 X0", "G55 G0 X0"], mpos: { x: -40 } },
  { name: "G10 L20 accounts for G92", init: { mpos: { x: -30 }, g92Offset: { x: 5 } }, lines: ["G10 L20 P0 X0", "G0 X0"], mpos: { x: -30 } },
  { name: "G92 sets current", init: { ...OFF, mpos: { x: -30 } }, lines: ["G92 X0", "G0 X10"], mpos: { x: -20 } },
  { name: "G92 in inch", init: { ...OFF, mpos: { x: -30 } }, lines: ["G20 G92 X1", "G0 X0"], mpos: { x: -55.4 } },
  { name: "G92.1 clears", init: { ...OFF, mpos: { x: -30 } }, lines: ["G92 X0", "G92.1", "G0 X10"], mpos: { x: -90 } },
  { name: "G49 clears tool offset", init: { toolOffset: { z: -7 } }, lines: ["G49", "G0 Z0"], mpos: { z: 0 } },
  { name: "tool offset in mapping", init: { toolOffset: { z: -7 } }, lines: ["G0 Z0"], mpos: { z: -7 } },
  { name: "modal motion with bare axes", init: OFF, lines: ["G1 F100", "X1", "Y1"], mpos: { x: -99, y: -49 } },
  { name: "program end resets G91 and WCS", init: OFF, lines: ["G55 G91", "M30", "G0 X0"], mpos: { x: -100 } },
];

describe("positions", () => {
  it.each(posCases)("$name", (c) => {
    const { last, results } = seq(c.lines, c.init, c.opts);
    close(last.state.mpos, c.mpos);
    const m = last.moves[last.moves.length - 1];
    if (c.uncertainLast !== undefined) expect(m?.uncertain === true).toBe(c.uncertainLast);
    const unsup = results.some((r) => r.unsupported);
    expect(unsup).toBe(c.unsupported ?? false);
  });
});

describe("moves", () => {
  it("records kind, from/to, feed, line, offset", () => {
    const { moves } = seq(["G0 X1", "G1 X2 F300", "G91 G1 Y1"], OFF);
    expect(moves.map((m) => m.kind)).toEqual(["rapid", "feed", "feed"]);
    expect(moves.map((m) => m.line)).toEqual([1, 2, 3]);
    expect(moves[0]!.feed).toBeNull();
    expect(moves[1]!.feed).toBe(300);
    close(moves[1]!.from, { x: -99 });
    close(moves[1]!.to, { x: -98 });
    close(moves[1]!.offset, { x: -100, y: -50, z: -20 });
    expect(moves[2]!.from).toBe(moves[1]!.to);
    expect(moves.some((m) => m.uncertain)).toBe(false);
  });
  it("feed converts from inch/min", () => {
    const { moves } = seq(["G20 G1 X1 F10"]);
    expect(moves[0]!.feed).toBeCloseTo(254);
  });
  it("G1 without feed warns", () => {
    const { warnings } = seq(["G1 X1"]);
    expect(warnings.some((w) => /feed/.test(w.message))).toBe(true);
  });
  it("step snapshot is detached", () => {
    const it = new Interpreter(OFF);
    const r = it.step("G0 X1");
    r.state.wcsOffsets.G54 = { x: 0, y: 0, z: 0, a: 0 };
    expect(it.step("G0 X0").state.mpos.x).toBe(-100);
  });
  it("events: spindle, tool change, coolant, dwell, pause, end", () => {
    const { results } = seq(["M3 S12000", "S8000", "M5", "T2 M6", "M7 M8", "M9", "G4 P1.5", "M0", "M1", "M30"]);
    const ev = results.flatMap((r) => r.events);
    expect(ev).toEqual([
      { type: "spindle", line: 1, state: "cw", speed: 12000 },
      { type: "spindle", line: 2, state: "cw", speed: 8000 },
      { type: "spindle", line: 3, state: "off", speed: 8000 },
      { type: "toolChange", line: 4, tool: 2 },
      { type: "coolant", line: 5, mist: true, flood: true },
      { type: "coolant", line: 6, mist: false, flood: false },
      { type: "dwell", line: 7, seconds: 1.5 },
      { type: "pause", line: 8, optional: false },
      { type: "pause", line: 9, optional: true },
      { type: "programEnd", line: 10 },
    ]);
    expect(results.some((r) => r.unsupported)).toBe(false);
  });
  it("M6 makes position and Z tool offset uncertain; G53 clears position", () => {
    const { results } = seq(["T1 M6", "G0 X1", "G0 Z1", "G53 G0 X-5 Y-5 Z-1", "G0 X2", "G0 Z2"], OFF);
    expect(maskAxes(results[0]!.state.uncertain.position)).toEqual(["x", "y", "z"]);
    expect(results[1]!.moves[0]!.uncertain).toBe(true);
    expect(results[2]!.moves[0]!.uncertain).toBe(true);
    expect(results[3]!.moves[0]!.uncertain).toBe(true); // from is uncertain
    expect(results[4]!.moves[0]!.uncertain).toBeUndefined(); // X: certain mapping, certain start
    expect(results[5]!.moves[0]!.uncertain).toBe(true); // Z in work coords: tool offset unknown
  });
  it("toolChangeUncertain=false keeps it certain", () => {
    const { results } = seq(["T1 M6", "G0 X1"], OFF, { toolChangeUncertain: false });
    expect(results[1]!.moves[0]!.uncertain).toBeUndefined();
  });
});

describe("arcs", () => {
  const radiusOk = (m: Move, cx: number, cy: number, r: number): void => {
    const p = m.path!;
    for (let i = 0; i < p.length; i += 4) expect(Math.hypot(p[i]! - cx, p[i + 1]! - cy)).toBeCloseTo(r, 6);
  };
  const extent = (m: Move) => {
    const p = m.path!;
    const xs: number[] = [m.from.x], ys: number[] = [m.from.y], zs: number[] = [m.from.z];
    for (let i = 0; i < p.length; i += 4) {
      xs.push(p[i]!);
      ys.push(p[i + 1]!);
      zs.push(p[i + 2]!);
    }
    return { minX: Math.min(...xs), maxX: Math.max(...xs), minY: Math.min(...ys), maxY: Math.max(...ys), minZ: Math.min(...zs), maxZ: Math.max(...zs) };
  };
  it("G3 quarter circle IJ", () => {
    const { moves, results } = seq(["G0 X10 Y0", "G3 X0 Y10 I-10 J0 F100"]);
    const m = moves[1]!;
    expect(m.kind).toBe("arc");
    close(m.to, { x: 0, y: 10 });
    radiusOk(m, 0, 0, 10);
    const e = extent(m);
    expect(e.minX).toBeCloseTo(0);
    expect(e.maxY).toBeCloseTo(10);
    expect(e.minY).toBeCloseTo(0);
    expect(results[1]!.unsupported).toBe(false);
    // passes through the 45 degree point (CCW)
    const p = m.path!;
    const mid = p.findIndex((_, i) => i % 4 === 0 && Math.abs(p[i]! - p[i + 1]!) < 0.5);
    expect(mid).toBeGreaterThanOrEqual(0);
    expect(p[mid]!).toBeGreaterThan(6);
  });
  it("G2 quarter circle IJ (CW)", () => {
    const { moves } = seq(["G0 X0 Y10", "G2 X10 Y0 I0 J-10 F100"]);
    radiusOk(moves[1]!, 0, 0, 10);
    const e = extent(moves[1]!);
    expect(e.maxX).toBeCloseTo(10);
    expect(e.minX).toBeCloseTo(0);
    expect(e.minY).toBeCloseTo(0);
  });
  it("R form short arc (R+)", () => {
    const { moves } = seq(["G2 X10 Y10 R10 F100"]);
    radiusOk(moves[0]!, 10, 0, 10);
    const e = extent(moves[0]!);
    expect(e.minX).toBeCloseTo(0);
    expect(e.maxY).toBeCloseTo(10);
  });
  it("R form long arc (R-)", () => {
    const { moves } = seq(["G2 X10 Y10 R-10 F100"]);
    radiusOk(moves[0]!, 0, 10, 10);
    const e = extent(moves[0]!);
    expect(e.minX).toBeCloseTo(-10, 2);
    expect(e.maxY).toBeCloseTo(20, 2);
  });
  it("R form in inches", () => {
    const { moves } = seq(["G20 G2 X1 Y1 R1 F10"]);
    radiusOk(moves[0]!, 25.4, 0, 25.4);
  });
  it("full circle with IJ", () => {
    const { moves } = seq(["G0 X10 Y0", "G2 X10 Y0 I-10 J0 F100"]);
    const m = moves[1]!;
    close(m.to, { x: 10, y: 0 });
    radiusOk(m, 0, 0, 10);
    const e = extent(m);
    expect(e.minX).toBeCloseTo(-10, 2);
    expect(e.maxX).toBeCloseTo(10, 2);
    expect(e.minY).toBeCloseTo(-10, 2);
    expect(e.maxY).toBeCloseTo(10, 2);
  });
  it("full circle without axis words", () => {
    const { moves } = seq(["G0 X10 Y0", "G3 I-10 F100"]);
    expect(extent(moves[1]!).minX).toBeCloseTo(-10, 2);
  });
  it("helical arc interpolates Z", () => {
    const { moves } = seq(["G0 X10", "G2 X10 Y0 Z-5 I-10 F100"]);
    const p = moves[1]!.path!;
    const n = p.length / 4;
    expect(p[Math.floor(n / 2) * 4 + 2]!).toBeLessThan(-1);
    close(moves[1]!.to, { z: -5 });
  });
  it("G18 arc in ZX plane (CCW passes +Z)", () => {
    const { moves } = seq(["G18 G3 X10 Z0 I5 K0 F100"]);
    const e = extent(moves[0]!);
    expect(e.maxZ).toBeCloseTo(5, 2);
    expect(e.minY).toBe(0);
  });
  it("G19 arc in YZ plane", () => {
    const { moves } = seq(["G19 G2 Y10 Z0 J5 K0 F100"]);
    const e = extent(moves[0]!);
    expect(Math.max(Math.abs(e.maxZ), Math.abs(e.minZ))).toBeCloseTo(5, 2);
    close(moves[0]!.to, { y: 10, z: 0 });
  });
  it("arc in work coords uses offsets", () => {
    const { moves } = seq(["G0 X10 Y0", "G3 X0 Y10 I-10 F100"], OFF);
    radiusOk(moves[1]!, -100, -50, 10);
  });
  it("relative arc endpoint", () => {
    const { moves } = seq(["G91 G0 X10", "G3 X-10 Y10 I-10 F100"]);
    close(moves[1]!.to, { x: 0, y: 10 });
  });
  const arcErrors: [string, string[]][] = [
    ["R too small", ["G2 X10 Y0 R2 F100"]],
    ["R and IJ", ["G2 X10 Y0 R5 I5 F100"]],
    ["R full circle", ["G2 X0 Y0 R5 F100"]],
    ["no offsets", ["G2 X10 Y0 F100"]],
    ["K in XY plane", ["G2 X10 K5 F100"]],
  ];
  it.each(arcErrors)("arc error: %s", (_n, lines) => {
    const { last } = seq(lines);
    expect(last.error).toBeDefined();
    expect(last.unsupported).toBe(true);
  });
  it("radius mismatch -> unsupported + uncertain", () => {
    const { last } = seq(["G2 X10 Y0 I3 J0 F100"]);
    expect(last.unsupported).toBe(true);
    expect(last.moves[0]!.uncertain).toBe(true);
  });
});

describe("probing", () => {
  it("G38.2 is a probe move by a relative delta (Z1 firmware), uncertain", () => {
    const { last } = seq(["G90", "G38.2 Z-10 F100"], OFF);
    const m = last.moves[0]!;
    expect(m.kind).toBe("probe");
    expect(m.probe).toBe(true);
    expect(m.uncertain).toBe(true);
    expect(m.to.z).toBeCloseTo(m.from.z - 10);
    expect(m.to.x).toBeCloseTo(m.from.x);
    expect(maskAxes(last.state.uncertain.position)).toEqual(["z"]);
    expect(last.events).toEqual([{ type: "probe", line: 2, mode: "G38.2" }]);
  });
  it.each(["G38.3", "G38.4", "G38.5"])("%s also a probe", (g) => {
    const { last } = seq([`G91 ${g} X5 F50`]);
    expect(last.moves[0]!).toMatchObject({ kind: "probe", probe: true, uncertain: true });
    close(last.moves[0]!.to, { x: 5 });
  });
  it("probe without feed is an error", () => {
    expect(seq(["G38.2 Z-10"]).last.error).toMatch(/feed/);
  });
  it("probe does not replace modal motion", () => {
    const { moves } = seq(["G1 X0 F100", "G38.2 Z-1", "X5"]);
    expect(moves[2]!.kind).toBe("feed");
  });
  it("absolute move after probe restores certainty", () => {
    const { results } = seq(["G38.2 Z-10 F100", "G0 Z5", "G0 Z6"], OFF);
    expect(results[1]!.moves[0]!.uncertain).toBe(true);
    expect(results[2]!.moves[0]!.uncertain).toBeUndefined();
  });
  it("relative move after probe stays uncertain", () => {
    const { results } = seq(["G38.2 Z-10 F100", "G91 G0 Z5", "G0 Z1"], OFF);
    expect(results[2]!.moves[0]!.uncertain).toBe(true);
  });
  it("G10 L20 after probe makes that WCS axis uncertain until G53", () => {
    const { results } = seq(["G38.2 Z-10 F100", "G10 L20 P0 Z0", "G53 G0 Z-1", "G0 X1", "G0 Z5"], OFF);
    expect(maskAxes(results[1]!.state.uncertain.wcs.G54)).toEqual(["z"]);
    expect(results[2]!.moves[0]!.uncertain).toBe(true); // starts from uncertain Z
    expect(results[3]!.moves[0]!.uncertain).toBeUndefined();
    expect(results[4]!.moves[0]!.uncertain).toBe(true);
    // G10 L2 explicit value clears it
    const r2 = seq(["G38.2 Z-10 F100", "G10 L20 P0 Z0", "G10 L2 P1 Z-20", "G53 G0 Z-1", "G0 Z5"], OFF);
    expect(r2.results[4]!.moves[0]!.uncertain).toBeUndefined();
  });
});

describe("jog ($J)", () => {
  const jogCases: [string, string[], Partial<Vec4>][] = [
    ["$J=G91 relative", ["$J=G91 X1 F500"], { x: 1 }],
    ["$J axis words default relative", ["$J X1 Y-2"], { x: 1, y: -2 }],
    ["$J relative even when modal G90", ["G90", "$J X1", "$J X1"], { x: 2 }],
    ["$J G90 absolute work", ["$J G90 X0"], { x: -100 }],
    ["$J=G90 absolute work", ["$J=G90 X1 Y1"], { x: -99, y: -49 }],
    ["$J G53 absolute machine", ["$J G53 Z-1"], { z: -1 }],
    ["$J G20 inch", ["$J G20 X1"], { x: 25.4 }],
    ["$J uses modal inch", ["G20", "$J X1"], { x: 25.4 }],
    ["$J A axis", ["$J A15"], { a: 15 }],
  ];
  it.each(jogCases)("%s", (_n, lines, mpos) => {
    const { last } = seq(lines, OFF);
    close(last.state.mpos, mpos);
    expect(last.moves[0]!.kind).toBe("jog");
    expect(last.unsupported).toBe(false);
  });
  it("jog does not change modal state or feed", () => {
    const { last } = seq(["G1 F100", "$J=G91 X1 F2000"], OFF);
    expect(last.state.distance).toBe("absolute");
    expect(last.state.feed).toBe(100);
    expect(last.moves[0]!.feed).toBe(2000);
  });
  it.each(["$J", "$J=", "$J X1 S5", "$J G91 G90 X1", "$J G1 X1", "$J X1 X2", "$J X1.2.3", "$J -c X1"])("jog error %j", (l) => {
    expect(seq([l]).last.error).toBeDefined();
  });
});

describe("homing, G28/G30", () => {
  it("$H: Z first, then XY to home (Z1 default -1,-1,-1)", () => {
    const { last } = seq(["$H"], { mpos: { x: -50, y: -60, z: -20, a: 7 }, homed: false });
    expect(last.moves.map((m) => m.kind)).toEqual(["home", "home"]);
    close(last.moves[0]!.to, { x: -50, y: -60, z: -1 });
    close(last.moves[1]!.to, { x: -1, y: -1, z: -1, a: 7 });
    expect(last.moves[0]!.uncertain).toBe(true); // unhomed start
    expect(last.state.homed).toBe(true);
    expect(last.state.uncertain.position).toBe(0);
    expect(last.events).toEqual([{ type: "homing", line: 1 }]);
  });
  it("$H clears probe uncertainty; custom home position", () => {
    const { last } = seq(["G38.2 Z-5 F10", "$H"], {}, { homePosition: { x: -2, y: -3, z: -4 } });
    close(last.state.mpos, { x: -2, y: -3, z: -4 });
    expect(last.state.uncertain.position).toBe(0);
  });
  it("G28.2 homes too", () => {
    expect(seq(["G28.2"]).last.moves.map((m) => m.kind)).toEqual(["home", "home"]);
  });
  it("G28 (smoothie): XY to stored, Z unchanged, uncertain", () => {
    const { last } = seq(["G28"], { mpos: { x: -50, y: -50, z: -20 }, storedPositions: { g28: { x: -5, y: -6, z: -7 } } });
    expect(last.moves).toHaveLength(1);
    close(last.moves[0]!.to, { x: -5, y: -6, z: -20 });
    expect(last.moves[0]!.uncertain).toBe(true);
    expect(last.state.uncertain.position).toBe(0); // stored position known
  });
  it("G28 with unknown stored positions leaves XY uncertain", () => {
    const { last } = seq(["G28"]);
    expect(maskAxes(last.state.uncertain.position)).toEqual(["x", "y"]);
  });
  it("G28 with axis words in smoothie mode is unsupported", () => {
    const { last } = seq(["G28 Z5"]);
    expect(last.unsupported).toBe(true);
    expect(last.moves).toHaveLength(1);
  });
  it("G30 uses the G30 position", () => {
    const { last } = seq(["G30"], { storedPositions: { g30: { x: -9, y: -8 } } });
    close(last.state.mpos, { x: -9, y: -8 });
  });
  it("G28 grbl mode: intermediate then all axes", () => {
    const { last } = seq(["G91 G28 Z5"], { mpos: { z: -20 }, storedPositions: { g28: { x: -5, y: -6, z: -7 } } }, { g28Mode: "grbl" });
    expect(last.moves).toHaveLength(2);
    close(last.moves[0]!.to, { z: -15 });
    close(last.moves[1]!.to, { x: -5, y: -6, z: -7 });
    expect(last.moves.every((m) => m.uncertain)).toBe(true);
  });
  it("G28.1 stores the current position", () => {
    const { last } = seq(["G53 G0 X-11 Y-12", "G28.1", "G0 X0 Y0", "G28"]);
    close(last.state.mpos, { x: -11, y: -12 });
    expect(last.state.uncertain.position).toBe(0);
  });
});

describe("canned cycles", () => {
  const zs = (ms: Move[]) => ms.map((m) => `${m.kind}:${+m.to.x.toFixed(3)},${+m.to.y.toFixed(3)},${+m.to.z.toFixed(3)}`);
  it("G81 G98 expands and repeats on X", () => {
    const { results } = seq(["G0 Z10", "G81 X5 Y5 Z-3 R2 F100", "X10"]);
    expect(zs(results[1]!.moves)).toEqual(["rapid:5,5,10", "rapid:5,5,2", "feed:5,5,-3", "rapid:5,5,10"]);
    expect(zs(results[2]!.moves)).toEqual(["rapid:10,5,10", "rapid:10,5,2", "feed:10,5,-3", "rapid:10,5,10"]);
    expect(results[1]!.moves.every((m) => m.uncertain)).toBe(true);
    expect(results[1]!.unsupported).toBe(false);
  });
  it("G99 retracts to R", () => {
    const { last } = seq(["G0 Z10", "G99 G81 X0 Y0 Z-1 R1 F100"]);
    expect(zs(last.moves).at(-1)).toBe("rapid:0,0,1");
  });
  it("G82 dwells", () => {
    const { last } = seq(["G0 Z10", "G82 X0 Y0 Z-1 R1 P0.5 F100"]);
    expect(last.events).toEqual([{ type: "dwell", line: 2, seconds: 0.5 }]);
  });
  it("G83 pecks", () => {
    const { last } = seq(["G0 Z10", "G83 X0 Y0 Z-3 R2 Q1 F100"]);
    const feeds = last.moves.filter((m) => m.kind === "feed").map((m) => m.to.z);
    expect(feeds).toEqual([1, 0, -1, -2, -3]);
    expect(Math.min(...last.moves.map((m) => m.to.z))).toBe(-3);
    expect(zs(last.moves).at(-1)).toBe("rapid:0,0,10");
  });
  it("G81 in G54 with offsets", () => {
    const { last } = seq(["G0 Z10", "G81 X0 Y0 Z-1 R1 F100"], OFF);
    expect(Math.min(...last.moves.map((m) => m.to.z))).toBeCloseTo(-21);
  });
  it("G80 cancels; bare axes are then unsupported", () => {
    const { last } = seq(["G81 X0 Y0 Z-1 R1 F100", "G80", "X5"]);
    expect(last.unsupported).toBe(true);
    expect(last.moves).toHaveLength(0);
  });
  it.each([["G81 X0 Y0 Z-1 F100"], ["G83 X0 Y0 Z-1 R1 F100"]])("cycle error %s", (l) => {
    expect(seq([l]).last.error).toBeDefined();
  });
});

describe("fail closed: unsupported and errors", () => {
  const cases: [string, string[], { error?: boolean; tainted?: boolean; uncertainMove?: boolean }][] = [
    ["unknown G (G43)", ["G43 H1"], { tainted: true }],
    ["unknown G with move", ["G51 G0 X1"], { tainted: true, uncertainMove: true }],
    ["unknown M (M999)", ["M999"], { tainted: true }],
    ["Carvera macro M-code", ["M480.1"], { tainted: true }],
    ["benign M114", ["M114"], {}],
    ["unsupported letter B", ["G0 X1 B2"], { uncertainMove: true }],
    ["unused word I on G0", ["G0 X1 I2"], {}],
    ["unused word P on G1", ["G1 X1 P2 F100"], {}],
    ["G10 L1 tool table", ["G10 L1 P1 Z5"], {}],
    ["G10 R rotation", ["G10 L2 P1 R30"], { tainted: true }],
    ["G90.1 arc mode", ["G90.1"], { tainted: true }],
    ["G93 inverse time", ["G93"], { tainted: true }],
    ["G53 alone", ["G53"], {}],
    ["G53 with arc", ["G53 G2 X1 I1 F100"], {}],
    ["shell command", ["play /sd/x.nc"], {}],
    ["config-set", ["config-set sd x 1"], {}],
    ["unknown $", ["$RST=*"], {}],
    ["$H with args", ["$H X"], {}],
    ["modal conflict", ["G0 G1 X1"], { error: true }],
    ["duplicate word", ["G0 X1 X2"], { error: true }],
    ["nonmodal + motion axes", ["G92 G0 X1"], { error: true }],
    ["M9 with M8", ["M8 M9"], { error: true }],
    ["G4 without P", ["G4"], { error: true }],
    ["G10 bad P", ["G10 L2 P9 X1"], { error: true }],
    ["fractional tool", ["T1.5"], { error: true }],
    ["malformed number", ["G0 X1.2.3"], { error: true }],
    ["expression", ["G0 X[1]"], { error: true }],
    ["G-code fraction", ["G1.23 X1"], { error: true }],
  ];
  it.each(cases)("%s", (_n, lines, exp) => {
    const { last } = seq(lines);
    expect(last.unsupported).toBe(true);
    expect(last.error !== undefined).toBe(exp.error ?? false);
    expect(last.state.tainted).toBe(exp.tainted ?? false);
    if (exp.uncertainMove) expect(last.moves[0]!.uncertain).toBe(true);
    if (exp.error) expect(last.moves).toHaveLength(0);
  });
  it("unknown code makes position uncertain afterwards", () => {
    const { last } = seq(["M999", "G91 G0 X1"]);
    expect(last.moves[0]!.uncertain).toBe(true);
    expect(last.state.uncertain.position & AXIS_BIT.x).toBeTruthy();
  });
  it("errors never throw and do not move", () => {
    const it = new Interpreter();
    for (const l of ["G0 X", "\u0000", "G2", "G38.2", "G10", "G81", "$J=", "#1=5"]) {
      expect(() => it.step(l)).not.toThrow();
    }
    expect(it.state.mpos).toEqual({ x: 0, y: 0, z: 0, a: 0 });
  });
  it("queries and unlock are not unsupported", () => {
    const { results } = seq(["$X", "$#", "$G", "$$", "$I"]);
    expect(results.every((r) => !r.unsupported)).toBe(true);
    expect(results.map((r) => r.events[0]!.type)).toEqual(["unlock", "query", "query", "query", "query"]);
  });
});
