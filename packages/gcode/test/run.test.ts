import { describe, expect, it } from "vitest";
import { MOVE_KIND_INDEX, run, toPolyline } from "../src/index.js";

const SAMPLE = `%
(sample job)
G21 G90 G54
G0 Z5
G0 X0 Y0
G1 Z-1 F100
G1 X10 F600
G1 Y10
M3 S10000
G4 P2
G0 Z5
M5
M30
G0 X999
%
`;

describe("run", () => {
  it("bounds, time, stats on a small file", () => {
    const r = run(SAMPLE, { mpos: { x: -100, y: -100, z: -10 }, wcsOffsets: { G54: { x: -100, y: -100, z: -30 } } });
    expect(r.errors).toEqual([]);
    expect(r.unsupportedLines).toBe(0);
    expect(r.lineCount).toBe(15);
    expect(r.linesAfterEnd).toBe(1); // G0 X999 after M30 is not executed
    expect(r.bounds.work).toEqual({ min: { x: 0, y: 0, z: -1, a: 0 }, max: { x: 10, y: 10, z: 20, a: 0 } });
    expect(r.bounds.machine!.min).toEqual({ x: -100, y: -100, z: -31, a: 0 });
    expect(r.bounds.machine!.max.x).toBe(-90);
    // rapids: Z -10->-25 (15) + 0 + Z 6 = 21 mm @3000; feeds 6@100 + 10@600 + 10@600; dwell 2
    const expected = (21 / 3000) * 60 + (6 / 100) * 60 + 1 + 1 + 2;
    expect(r.estimatedSeconds).toBeCloseTo(expected, 6);
    expect(r.spindleMax).toBe(10000);
    expect(r.wcsUsed).toEqual(["G54"]);
    expect(r.toolsUsed).toEqual([]);
    expect(r.anyUncertain).toBe(false);
    expect(r.finalState.programEnded).toBe(true);
  });

  it("collects tools, WCS, errors and unsupported lines", () => {
    const r = run(["T1 M6", "G55 G0 X0", "T3 M6", "G56", "G0 X1.2.3", "M999", "play x"].join("\n"));
    expect(r.toolsUsed).toEqual([1, 3]);
    expect(r.wcsUsed).toEqual(["G54", "G55", "G56"]);
    expect(r.errors.map((e) => e.line)).toEqual([5]);
    expect(r.unsupportedLines).toBe(3);
    expect(r.anyUncertain).toBe(true);
    expect(r.finalState.tainted).toBe(true);
  });

  it("arc bounds include the arc bulge", () => {
    const r = run("G0 X10 Y0\nG2 X10 Y0 I-10 J0 F100\n");
    expect(r.bounds.work!.min.x).toBeCloseTo(-10, 2);
    expect(r.bounds.work!.max.y).toBeCloseTo(10, 2);
    // circumference / feed
    expect(r.estimatedSeconds).toBeCloseTo((10 / 3000) * 60 + ((2 * Math.PI * 10) / 100) * 60, 0);
  });

  it("toPolyline: work coords, arc segments, kinds, lines", () => {
    const r = run("G0 X1 Y1\nG1 X2 F100\nG3 X2 Y1 I-1 J0\n", { mpos: { x: -50, y: -50, z: -10 }, wcsOffsets: { G54: { x: -50, y: -50, z: -10 } } });
    const p = toPolyline(r.moves);
    const arcSegs = r.moves[2]!.path!.length / 4;
    expect(p.kinds.length).toBe(2 + arcSegs);
    expect(p.positions.length).toBe(p.kinds.length * 6);
    expect([...p.positions.slice(0, 6)]).toEqual([0, 0, 0, 1, 1, 0]);
    expect(p.kinds[0]).toBe(MOVE_KIND_INDEX.rapid);
    expect(p.kinds[1]).toBe(MOVE_KIND_INDEX.feed);
    expect(p.kinds[2]).toBe(MOVE_KIND_INDEX.arc);
    expect(p.lines[2]).toBe(3);
    const last = p.positions.length - 3;
    expect(p.positions[last]).toBeCloseTo(2);
    expect(p.positions[last + 1]).toBeCloseTo(1);
  });

  it("toPolyline: work A per segment endpoint for rotary files, undefined for 3-axis files", () => {
    expect(toPolyline(run("G0 X1 Y1\nG1 X2 F100\n").moves).angles).toBeUndefined();
    const r = run("G0 X5 Z20\nG1 Z10 F300\nG1 X-30 A360 F800\nG0 A0\n", { mpos: { x: -60, y: -100, z: -50 }, wcsOffsets: { G54: { x: -60, y: -100, z: -56 } } });
    const p = toPolyline(r.moves);
    expect(p.angles).toBeDefined();
    expect(p.angles!.length).toBe(p.kinds.length * 2);
    const i = r.moves.findIndex((m) => m.to.a === 360);
    expect([p.angles![i * 2], p.angles![i * 2 + 1]]).toEqual([0, 360]);
    expect([...p.positions.slice(i * 6, i * 6 + 6)]).toEqual([5, 0, 10, -30, 0, 10]);
  });

  it("perf: ~3 MB / 200k-line file in < 2 s", () => {
    const lines: string[] = ["G21 G90 G54", "M3 S12000", "G0 Z5", "G1 Z-1 F800"];
    let i = 0;
    while (lines.length < 200_000) {
      const x = (i % 200) * 0.5;
      const y = Math.floor(i / 200) % 200 * 0.5;
      if (i % 10 === 0) lines.push(`G2 X${(x + 2).toFixed(4)} Y${y.toFixed(4)} I1.0000 J0.0000 F1200 (arc)`);
      else lines.push(`N${i} G1 X${x.toFixed(4)} Y${y.toFixed(4)} Z${(-1 - (i % 7) * 0.1).toFixed(4)} F1500`);
      i++;
    }
    lines.push("M30");
    const text = lines.join("\n");
    expect(text.length).toBeGreaterThan(2_500_000);
    const t0 = performance.now();
    const r = run(text);
    const poly = toPolyline(r.moves);
    const ms = performance.now() - t0;
    console.log(`perf: ${(text.length / 1e6).toFixed(2)} MB, ${r.lineCount} lines, ${r.moves.length} moves, ${poly.kinds.length} segments in ${ms.toFixed(0)} ms`);
    expect(r.lineCount).toBe(lines.length);
    expect(r.errors).toEqual([]);
    expect(ms).toBeLessThan(2000);
  });
});
