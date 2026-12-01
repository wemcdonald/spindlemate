import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { meshBounds } from "../src/bed/model.ts";
import { finish, formatOf, occtToRaw, parseWorkerFormat, STEP_PARAMS, type OcctResult } from "../src/model/parseMesh.ts";

const ascii = `solid t
facet normal 0 0 1
 outer loop
  vertex 0 0 0
  vertex 10 0 0
  vertex 10 20 0
 endloop
endfacet
facet normal 0 0 1
 outer loop
  vertex 0 0 0
  vertex 10 20 0
  vertex 0 20 0
 endloop
endfacet
endsolid t
`;

describe("model parsing", () => {
  it("formats by extension", () => {
    expect(formatOf("a/b.STEP")).toBe("step");
    expect(formatOf("x.stp")).toBe("step");
    expect(formatOf("x.glb")).toBe("glb");
    expect(formatOf("x.3mf")).toBe("3mf");
    expect(formatOf("x.dwg")).toBeUndefined();
  });

  it("ASCII STL → welded indexed mesh", async () => {
    const m = await parseWorkerFormat("stl", new TextEncoder().encode(ascii).buffer as ArrayBuffer, 1000);
    expect(m.index.length).toBe(6);
    expect(m.positions.length).toBe(4 * 3); // shared corners merged
    expect(meshBounds(m)).toEqual({ min: { x: 0, y: 0, z: 0 }, max: { x: 10, y: 20, z: 0 } });
  });

  it("an empty model is an error, not a blank bed", () => {
    expect(() => finish({ positions: new Float32Array(0), index: undefined }, 10)).toThrow(/no triangles/);
  });

  it("STEP via occt-import-js (its own 10 mm test cube), mm units", async () => {
    const require = createRequire(import.meta.url);
    const pkg = require.resolve("occt-import-js/package.json");
    const init = require("occt-import-js") as (o?: object) => Promise<{ ReadFile: (f: string, b: Uint8Array, p: unknown) => OcctResult }>;
    const occt = await init();
    const bytes = readFileSync(join(dirname(pkg), "test/testfiles/cube-10x10mm/Cube 10x10.stp"));
    const m = finish(occtToRaw(occt.ReadFile("step", new Uint8Array(bytes), STEP_PARAMS)), 100_000);
    const b = meshBounds(m)!;
    expect(b.max.x - b.min.x).toBeCloseTo(10, 3);
    expect(b.max.y - b.min.y).toBeCloseTo(10, 3);
    expect(b.max.z - b.min.z).toBeCloseTo(10, 3);
    expect(m.index.length / 3).toBeGreaterThanOrEqual(12);
  }, 30000);
});
