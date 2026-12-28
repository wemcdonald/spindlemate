import { describe, expect, it } from "vitest";
import type { Process } from "@spindlemate/protocol";
import { originDetail, originRows, originUse, originValues } from "../src/workOrigins.ts";

const proc = {
  id: "p:main",
  partId: "p",
  name: "P",
  version: 1,
  setups: [
    { id: "s1", name: "Setup 1: vise", wcs: "G54", fixtureId: undefined, stock: undefined, clearanceZ: undefined, model: undefined },
    { id: "s2", name: "Setup 2: rotary", wcs: "G54", fixtureId: undefined, stock: undefined, clearanceZ: undefined, model: undefined },
  ],
  ops: [{ id: "op50", label: "Op 50", title: "Probe file", kind: "cut", setupId: "s2", requires: [], passIf: [], notes: undefined, file: "a.nc", segment: undefined, expect: [], stores: { crown_x55: { label: "Crown height at X55, A0°", from: "G59.Z" }, crown_a90: { label: "Crown height at X55, A90°", from: "G59.1.Z" } } }],
} as unknown as Process;

describe("work origin picker rows", () => {
  it("say which setups use a slot, what a file stores in it, and its values", () => {
    const rows = originRows({ G54: { x: -100, y: -90, z: -46.327, a: 0, b: 0 }, G59: { x: 0, y: 0, z: 14.236, a: 0, b: 0 } }, proc);
    const g54 = rows.find((r) => r.wcs === "G54")!;
    expect(g54.name).toBe("Work origin 1");
    expect(originUse(g54)).toBe("Setup 1: vise, Setup 2: rotary");
    expect(originDetail(g54)).toBe("used by Setup 1: vise and Setup 2: rotary");
    expect(originValues(g54)).toBe("X -100 · Y -90 · Z -46.327");
    const g59 = rows.find((r) => r.wcs === "G59")!;
    expect(originUse(g59)).toBe("probe data");
    // G59.1 is its own slot, not G59's
    expect(g59.holds).toEqual(["Crown height at X55, A0°"]);
    expect(rows.find((r) => r.wcs === "G59.1")!.holds).toEqual(["Crown height at X55, A90°"]);
    expect(originDetail(g59)).toBe("Crown height at X55, A0°");
    const g57 = rows.find((r) => r.wcs === "G57")!;
    expect(g57.set).toBe(false);
    expect(originValues(g57)).toBe("not set");
    expect(originDetail(g57)).toBeUndefined();
    expect(rows.filter((r) => r.extended).map((r) => r.wcs)).toEqual(["G59.1", "G59.2", "G59.3"]);
  });

  it("without a Part, slots are just numbered", () => {
    const rows = originRows({}, undefined);
    expect(rows[0]).toMatchObject({ wcs: "G54", name: "Work origin 1", uses: [], holds: [], set: false });
  });
});
