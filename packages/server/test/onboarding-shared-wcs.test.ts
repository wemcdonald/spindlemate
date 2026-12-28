import { describe, expect, it } from "vitest";
import type { Op, Process, Setup } from "@spindlemate/protocol";
import { parseProcessYaml, sharedWcsIssues, validateProcess } from "../src/projects/process.js";

const setup = (id: string, name: string, wcs: Setup["wcs"]): Setup => ({ id, name, wcs, fixtureId: undefined, stock: undefined, clearanceZ: undefined, model: undefined });
const base = { requires: [], passIf: [], notes: undefined };
const cut = (id: string, setupId: string, title: string): Op => ({ ...base, id, label: id, title, kind: "cut", setupId, file: `${id}.nc`, segment: undefined, expect: [] });
const manual = (id: string, setupId: string): Op => ({ ...base, id, label: id, title: "Flip it", kind: "manual", setupId, checklist: ["Flip it"] });
const probeRoutine = (id: string, setupId: string, zeroWcs: string): Op => ({ ...base, id, label: id, title: "Touch off the top", kind: "probe", setupId, routine: "probeZ", params: { maxDepth: 20, zeroWcs }, plan: undefined, outputs: {} });
const probePlan = (id: string, setupId: string, gcode: string[][]): Op => ({
  ...base,
  id,
  label: id,
  title: "Probe",
  kind: "probe",
  setupId,
  routine: undefined,
  params: undefined,
  plan: { title: "p", summary: "", steps: gcode.map((g) => ({ description: "s", gcode: g })) },
  outputs: {},
});
const adjust = (id: string, setupId: string, target: string): Op => ({ ...base, id, label: id, title: "Lower Z", kind: "adjust", setupId, changes: [{ target, expr: "-0.1", label: "z" }] });

const proc = (setups: Setup[], ops: Op[]): Process => ({ id: "main", partId: undefined, name: "x", version: 0, setups, ops });
const two = [setup("setup1", "Setup 1", "G54"), setup("setup2", "Setup 2", "G54")];

describe("sharedWcsIssues: setups may share a WCS slot only if each later one zeroes it before cutting", () => {
  it("allows distinct slots", () => {
    expect(sharedWcsIssues(proc([setup("a", "A", "G54"), setup("b", "B", "G55")], [cut("op10", "a", "Face"), cut("op20", "b", "Face")]))).toEqual([]);
  });

  it("rejects a later setup that cuts on the shared zero without zeroing it, in plain words", () => {
    const issues = sharedWcsIssues(proc(two, [cut("op10", "setup1", "Profile"), manual("op20", "setup2"), cut("op30", "setup2", "Face")]));
    expect(issues).toEqual(["setups: Setup 2 shares G54 with Setup 1 but never zeroes it before 'Face'. Add a probe step, or give Setup 2 its own WCS."]);
  });

  it("rejects a later setup with no ops on the slot at all", () => {
    expect(sharedWcsIssues(proc(two, [cut("op10", "setup1", "Profile")]))[0]).toMatch(/Setup 2 shares G54 with Setup 1 but never zeroes it\. Add a probe step/);
  });

  it("accepts a probe routine that zeroes the slot before the first cut", () => {
    expect(sharedWcsIssues(proc(two, [cut("op10", "setup1", "Profile"), probeRoutine("op20", "setup2", "G54"), cut("op30", "setup2", "Face")]))).toEqual([]);
    expect(sharedWcsIssues(proc(two, [cut("op10", "setup1", "Profile"), probeRoutine("op20", "setup2", "wcs"), cut("op30", "setup2", "Face")]))).toEqual([]);
  });

  it("rejects a zeroing op that comes after the first cut, or zeroes another slot", () => {
    expect(sharedWcsIssues(proc(two, [cut("op10", "setup1", "Profile"), cut("op20", "setup2", "Face"), probeRoutine("op30", "setup2", "G54")]))).toHaveLength(1);
    expect(sharedWcsIssues(proc(two, [cut("op10", "setup1", "Profile"), probeRoutine("op20", "setup2", "G55"), cut("op30", "setup2", "Face")]))).toHaveLength(1);
  });

  it("reads inline plans: G10 L20 P0 into the active slot, or Pn naming it", () => {
    const ok = (g: string[][]) => sharedWcsIssues(proc(two, [cut("op10", "setup1", "Profile"), probePlan("op20", "setup2", g), cut("op30", "setup2", "Face")]));
    expect(ok([["G38.2 Z-10 F100"], ["G10 L20 P0 Z0"]])).toEqual([]);
    expect(ok([["G38.2 Z-10 F100"], ["G10 L20 P1 Z0"]])).toEqual([]);
    expect(ok([["G54"], ["G38.2 Z-10 F100"], ["G10 L20 P0 Z0 (zero)"]])).toEqual([]);
    expect(ok([["G55"], ["G38.2 Z-10 F100"], ["G10 L20 P0 Z0"]])).toHaveLength(1); // zeroes G55, not G54
    expect(ok([["G38.2 Z-10 F100"], ["; G10 L20 P0 Z0"]])).toHaveLength(1); // a comment writes nothing
    expect(ok([["G38.2 Z-10 F100"]])).toHaveLength(1);
  });

  it("reads adjust targets (G54.Z, wcs.Z, set:G54.Z)", () => {
    for (const t of ["G54.Z", "wcs.Z", "set:G54.Z"]) expect(sharedWcsIssues(proc(two, [cut("op10", "setup1", "Profile"), adjust("op20", "setup2", t), cut("op30", "setup2", "Face")]))).toEqual([]);
    expect(sharedWcsIssues(proc(two, [cut("op10", "setup1", "Profile"), adjust("op20", "setup2", "G55.Z"), cut("op30", "setup2", "Face")]))).toHaveLength(1);
  });

  it("is what validateProcess and parseProcessYaml enforce", () => {
    expect(() => validateProcess(proc(two, [cut("op10", "setup1", "Profile"), cut("op20", "setup2", "Face")]))).toThrow(/Setup 2 shares G54 with Setup 1 but never zeroes it before 'Face'/);
    const yaml = `name: x
setups: [{ id: s1, wcs: G54 }, { id: s2, name: Flipped, wcs: G54 }]
ops:
  - { id: op10, title: Profile, kind: cut, setup: s1, file: a.nc }
  - { id: op20, title: Touch off the top, kind: probe, setup: s2, routine: probeZ, params: { maxDepth: 20, zeroWcs: G54 } }
  - { id: op30, title: Face, kind: cut, setup: s2, file: b.nc }
`;
    expect(parseProcessYaml(yaml, undefined).setups.map((s) => s.wcs)).toEqual(["G54", "G54"]);
  });
});
