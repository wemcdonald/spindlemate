import { describe, expect, it } from "vitest";
import { DEFAULT_SAFETY_CONFIG, resolveRotary, type ModelPlacement, type Process, type ResolvedRotary } from "@spindlemate/protocol";
import { aboutAxis, apply, capTriangles, hull2D, mul, placementMatrix, silhouette, weld, type MeshData } from "../src/bed/model.ts";
import { buildRotaryScene, DEFAULT_ROTARY_DIMS, jawFacesViewer, primExtent, rotatePositions, rotYZ, wrapSegments } from "../src/bed/rotary.ts";
import { chooseModel, setupForRun } from "../src/bed/partContext.ts";
import { placeToolpath } from "../src/bed/scene.ts";

const close = (a: readonly number[], b: readonly number[], eps = 1e-6) => a.forEach((v, i) => expect(v).toBeCloseTo(b[i]!, -Math.log10(eps)));

const placement = (p: Partial<ModelPlacement["transform"]> & { units?: "mm" | "inch" } = {}): ModelPlacement => ({
  file: "m.stl",
  units: p.units ?? "mm",
  transform: { translate: p.translate ?? { x: 0, y: 0, z: 0 }, rotateDeg: p.rotateDeg ?? { x: 0, y: 0, z: 0 }, origin: p.origin ?? "wcs" },
});

describe("model placement", () => {
  it("origin wcs: model 0,0,0 lands on the setup's work zero", () => {
    const m = placementMatrix(placement(), { x: -60, y: -100, z: -56.265 })!;
    close(apply(m, 0, 0, 0), [-60, -100, -56.265]);
    close(apply(m, -22, 10, 0), [-82, -90, -56.265]);
  });

  it("no work zero known → can't place a wcs model; machine origin doesn't need one", () => {
    expect(placementMatrix(placement(), undefined)).toBeUndefined();
    const m = placementMatrix(placement({ origin: "machine", translate: { x: -100, y: -100, z: -50 } }), undefined)!;
    close(apply(m, 1, 2, 3), [-99, -98, -47]);
  });

  it("inch scales first, rotation X then Y then Z about the model origin, then translate", () => {
    close(apply(placementMatrix(placement({ units: "inch" }), { x: 0, y: 0, z: 0 })!, 1, 0, 0), [25.4, 0, 0]);
    // +90 about X takes +Y to +Z (right-hand)
    close(apply(placementMatrix(placement({ rotateDeg: { x: 90, y: 0, z: 0 } }), { x: 0, y: 0, z: 0 })!, 0, 1, 0), [0, 0, 1]);
    // X 90 then Z 90: +Y → +Z (X) → +Z (Z leaves it); +X → +X (X) → +Y (Z)
    const m = placementMatrix(placement({ rotateDeg: { x: 90, y: 0, z: 90 }, translate: { x: 5, y: 0, z: 0 } }), { x: 10, y: 20, z: 30 })!;
    close(apply(m, 0, 1, 0), [15, 20, 31]);
    close(apply(m, 1, 0, 0), [15, 21, 30]);
  });

  it("rotary: the model turns about the axis line (not the origin) by work A, right-hand about +X", () => {
    const axisY = -100, axisZ = -56;
    const m = placementMatrix(placement(), { x: -60, y: axisY, z: axisZ })!;
    // a point 10 above the axis on the model
    const top = apply(m, -5, 0, 10);
    close(top, [-65, -100, -46]);
    // A +90: +Z goes to -Y about the axis (right-hand about +X: y' = -z)
    close(apply(mul(aboutAxis(axisY, axisZ, 90), m), -5, 0, 10), [-65, -110, -56]);
    // the axis itself doesn't move
    close(apply(mul(aboutAxis(axisY, axisZ, 37), m), -5, 0, 0), [-65, -100, -56]);
    // same convention as the 2D helper
    close(rotYZ(axisY, axisZ + 10, axisY, axisZ, 90), [axisY - 10, axisZ]);
  });
});

describe("meshes and silhouettes", () => {
  // a 10 × 20 × 30 box as triangle soup
  const box = (): Float32Array => {
    const v = [[0, 0, 0], [10, 0, 0], [10, 20, 0], [0, 20, 0], [0, 0, 30], [10, 0, 30], [10, 20, 30], [0, 20, 30]];
    const f = [[0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7], [0, 1, 5], [0, 5, 4], [1, 2, 6], [1, 6, 5], [2, 3, 7], [2, 7, 6], [3, 0, 4], [3, 4, 7]];
    return Float32Array.from(f.flatMap((t) => t.flatMap((i) => v[i]!)));
  };

  it("weld merges STL soup into an indexed mesh", () => {
    const m = weld(box(), undefined);
    expect(m.positions.length).toBe(8 * 3);
    expect(m.index.length).toBe(36);
    expect(m.sourceTriangles).toBe(12);
  });

  it("capTriangles keeps small meshes and shrinks big ones under the cap", () => {
    const small = weld(box(), undefined);
    expect(capTriangles(small, 100)).toBe(small);
    // a finely tessellated sphere-ish grid: 200 × 200 quads on a plane, 80k triangles
    const n = 200;
    const pos: number[] = [];
    for (let i = 0; i <= n; i++) for (let j = 0; j <= n; j++) pos.push(i, j, Math.sin(i / 10) * 5);
    const idx: number[] = [];
    for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) {
      const a = i * (n + 1) + j, b = a + 1, c = a + n + 1, d = c + 1;
      idx.push(a, b, d, a, d, c);
    }
    const big: MeshData = { positions: Float32Array.from(pos), index: Uint32Array.from(idx), sourceTriangles: idx.length / 3 };
    const capped = capTriangles(big, 5000);
    expect(capped.index.length / 3).toBeLessThanOrEqual(5000);
    expect(capped.index.length / 3).toBeGreaterThan(500);
    expect(capped.sourceTriangles).toBe(80000);
  });

  it("hull and silhouette (Top: x,y; Front: x,z), in machine coords", () => {
    expect(hull2D([[0, 0], [1, 0], [1, 1], [0, 1], [0.5, 0.5]])).toHaveLength(4);
    const m = weld(box(), undefined);
    const at = placementMatrix(placement(), { x: -100, y: -50, z: -40 })!;
    const top = silhouette(m, at, "top");
    const xs = top.map((p) => p[0]), ys = top.map((p) => p[1]);
    expect([Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)]).toEqual([-100, -90, -50, -30]);
    const front = silhouette(m, at, "front");
    expect(Math.max(...front.map((p) => p[1]))).toBeCloseTo(-10, 6);
  });

  it("silhouette keeps a step along X (a stem on a flange), unlike a convex hull", () => {
    // flange 0..10 tall 30, stem 10..40 tall 10 (two boxes, side by side in X)
    const quadBox = (x0: number, x1: number, h: number): number[] => {
      const v = [[x0, 0, 0], [x1, 0, 0], [x1, 5, 0], [x0, 5, 0], [x0, 0, h], [x1, 0, h], [x1, 5, h], [x0, 5, h]];
      const f = [[0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7], [0, 1, 5], [0, 5, 4], [1, 2, 6], [1, 6, 5], [2, 3, 7], [2, 7, 6], [3, 0, 4], [3, 4, 7]];
      return f.flatMap((t) => t.flatMap((i) => v[i]!));
    };
    const m = weld(Float32Array.from([...quadBox(0, 10, 30), ...quadBox(10, 40, 10)]), undefined);
    const s = silhouette(m, placementMatrix(placement(), { x: 0, y: 0, z: 0 })!, "front", 40);
    const topAt = (x: number) => Math.max(...s.filter((p) => Math.abs(p[0] - x) < 0.6).map((p) => p[1]));
    expect(topAt(5.5)).toBeCloseTo(30, 6);
    expect(topAt(25.5)).toBeCloseTo(10, 6); // a hull would put this near 20
  });
});

const fwless: ResolvedRotary = resolveRotary({
  firmware: undefined,
  setup: { fixtureId: "rotary", stock: { kind: "cylinder", axis: "a", diameter: 32, length: 80, origin: { x: -140, y: -100, z: -56 } }, wcs: "G55" },
  wcsOffsets: {},
  fileHasA: false,
  manual: undefined,
  defaults: DEFAULT_ROTARY_DIMS,
});

describe("rotary module", () => {
  it("parts sit on the resolved axis; jaws grip the bar and turn with machine A", () => {
    const s = buildRotaryScene(fwless, DEFAULT_ROTARY_DIMS, 0, 0);
    expect(s.axis).toMatchObject({ y: -100, z: -56 });
    const chuck = s.prims.find((p) => p.role === "chuck")!;
    expect(primExtent(chuck, "z", -100, -56)).toMatchObject({ v0: -56 - 28, v1: -56 + 28 });
    const base = s.prims.find((p) => p.role === "base")!;
    expect(base.kind === "box" && base.min.z).toBe(-56 - DEFAULT_ROTARY_DIMS.axisHeight);
    const jaws = s.prims.filter((p) => p.kind === "jaw");
    expect(jaws).toHaveLength(3);
    expect(jaws.every((j) => j.kind === "jaw" && j.r0 === 16)).toBe(true);
    const turned = buildRotaryScene(fwless, DEFAULT_ROTARY_DIMS, 30, 30).prims.filter((p) => p.kind === "jaw");
    expect(turned.map((j) => j.kind === "jaw" && j.angleDeg)).toEqual([120, 240, 360]);
    // the jaw at 90° points up (+Z): seen from the Top, hidden from the Front only if it points +Y
    const up = jaws[0]!;
    expect(up.kind === "jaw" && jawFacesViewer(up, "y")).toBe(true);
  });

  it("wrapSegments: a 360° A move becomes a helix around the axis, split by angle", () => {
    // tool 10 above the axis at Y = axis, going from X 0 to X -36 while A turns 0 → 360
    const pos = Float32Array.from([0, -100, -46, -36, -100, -46]);
    const w = wrapSegments(pos, Uint8Array.of(1), Uint32Array.of(7), Float32Array.of(0, 360), -100, -56, 10);
    expect(w.kinds.length).toBe(36);
    expect([...w.lines].every((l) => l === 7)).toBe(true);
    expect([...w.source].every((s) => s === 0)).toBe(true);
    // every point stays 10 from the axis
    for (let i = 0; i < w.positions.length; i += 3) expect(Math.hypot(w.positions[i + 1]! + 100, w.positions[i + 2]! + 56)).toBeCloseTo(10, 4);
    // a quarter of the way (A 90) the cut is at -90° in the part's frame: R(-90)·(0, 10) = (10, 0) → Y +10
    const q = 9 * 6; // start of segment 9 (A = 90)
    close([w.positions[q]!, w.positions[q + 1]!, w.positions[q + 2]!], [-9, -90, -56], 1e-4);
    // turning the wrapped path by the live work A puts the point under the tool again
    const live = rotatePositions(Float32Array.from([w.positions[q]!, w.positions[q + 1]!, w.positions[q + 2]!]), -100, -56, 90);
    close([...live], [-9, -100, -46], 1e-4);
  });

  it("placeToolpath wraps a rotary file and checks travel on the real tool positions", () => {
    const tp = { positions: Float32Array.from([0, 0, 10, -30, 0, 10]), kinds: Uint8Array.of(1), lines: Uint32Array.of(3), angles: Float32Array.of(0, 180) };
    const off = { x: -60, y: -100, z: -56 };
    const flat = placeToolpath(tp, off, DEFAULT_SAFETY_CONFIG.travel);
    expect(flat.wrap).toBeUndefined();
    expect(flat.kinds.length).toBe(1);
    const wrapped = placeToolpath(tp, off, DEFAULT_SAFETY_CONFIG.travel, { axisY: -100, axisZ: -56 });
    expect(wrapped.wrap).toEqual({ axisY: -100, axisZ: -56 });
    expect(wrapped.kinds.length).toBe(45); // 180° in 4° steps
    expect(wrapped.outSegments).toBe(0);
    expect(wrapped.bounds!.min.z).toBeCloseTo(-66, 3); // the far side of the part
  });
});

describe("which setup and model the bed shows", () => {
  const proc: Pick<Process, "ops" | "setups"> = {
    setups: [
      { id: "s1", name: "Setup 1", fixtureId: "vise", wcs: "G54", stock: undefined, clearanceZ: undefined, model: undefined },
      { id: "s2", name: "Setup 2", fixtureId: "rotary", wcs: "G55", stock: undefined, clearanceZ: undefined, model: placement() },
    ],
    ops: [
      { id: "op10", label: "Op 10", title: "cut", kind: "manual", setupId: "s1", requires: [], passIf: [], notes: undefined, checklist: [] },
      { id: "op15", label: "Op 15", title: "think", kind: "manual", setupId: undefined, requires: [], passIf: [], notes: undefined, checklist: [] },
      { id: "op20", label: "Op 20", title: "rotary", kind: "manual", setupId: "s2", requires: [], passIf: [], notes: undefined, checklist: [] },
    ],
  };

  it("current op's setup, else the next op's", () => {
    expect(setupForRun({ cursor: { piece: 1, opId: "op10" } }, proc)?.id).toBe("s1");
    expect(setupForRun({ cursor: { piece: 1, opId: "op15" } }, proc)?.id).toBe("s2");
    expect(setupForRun({ cursor: undefined }, proc)).toBeUndefined();
    expect(setupForRun(undefined, proc)).toBeUndefined();
  });

  it("pick > setup model > part default; a pick can hide it", () => {
    const def = { ...placement(), file: "default.step" };
    const s2 = proc.setups[1]!;
    expect(chooseModel("p", { model: def }, s2, undefined)).toMatchObject({ placement: { file: "m.stl" }, why: "Setup 2's model" });
    expect(chooseModel("p", { model: def }, proc.setups[0], undefined)).toMatchObject({ placement: { file: "default.step" }, why: "the part's default model" });
    expect(chooseModel("p", { model: def }, s2, { partId: "p", file: undefined })).toBeUndefined();
    expect(chooseModel("p", { model: def }, s2, { partId: "p", file: "default.step" })?.placement).toBe(def);
    expect(chooseModel("p", { model: def }, s2, { partId: "p", file: "other.glb" })?.placement.transform.origin).toBe("wcs");
    expect(chooseModel("p", { model: def }, s2, { partId: "other", file: undefined })?.placement.file).toBe("m.stl");
    expect(chooseModel(undefined, { model: def }, s2, undefined)).toBeUndefined();
  });
});
