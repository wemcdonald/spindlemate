import { describe, expect, it } from "vitest";
import type { Op, Process } from "@spindlemate/protocol";
import {
  addOp,
  addSetup,
  changeKind,
  deleteOp,
  duplicateOp,
  earlierValues,
  emptyProcess,
  exprRefs,
  groupSteps,
  KIND_ORDER,
  localProblems,
  moveOp,
  moveOpTo,
  newOp,
  nextOpId,
  ownValues,
  parseServerProblems,
  problemCount,
  removeSetup,
  replaceSetup,
  sameProcess,
  sharedWcs,
} from "../src/components/part/stepModel.ts";

const s1 = { id: "s1", name: "Vise", fixtureId: undefined, wcs: "G54" as const, stock: undefined, clearanceZ: undefined, model: undefined };
const s2 = { ...s1, id: "s2", name: "Flipped", wcs: "G55" as const };

function proc(): Process {
  const p = { ...emptyProcess("p", "Bracket"), setups: [s1, s2] };
  let out = p;
  out = addOp(out, { ...newOp("manual", "op10", s1, []), title: "Clamp", checklist: ["Clamp it"] });
  out = addOp(out, { ...newOp("probe", "op20", s1, []), outputs: { top: "topZ" } });
  out = addOp(out, newOp("cut", "op30", s1, ["gcode/op1.nc"]));
  out = addOp(out, { ...newOp("manual", "op40", s2, []), title: "Flip", checklist: ["Flip onto parallels"] });
  out = addOp(out, { ...newOp("measure", "op50", s2, []), features: [{ name: "thickness", where: "corners", nominal: 6, tolMinus: 0.02, tolPlus: 0.02, unit: "mm" }] });
  return out;
}

const ids = (p: Process) => p.ops.map((o) => `${o.id}@${o.setupId ?? "-"}`);

describe("new steps", () => {
  it("numbers ids by tens past the highest", () => {
    expect(nextOpId([])).toBe("op10");
    expect(nextOpId(proc().ops)).toBe("op60");
    expect(nextOpId([{ ...proc().ops[0]!, id: "op15" }])).toBe("op20");
  });

  it("every kind starts with a title, its setup, and the first G-code file for cuts", () => {
    for (const k of KIND_ORDER) {
      const op = newOp(k, "op10", s2, ["gcode/a.nc"]);
      expect(op.kind).toBe(k);
      expect(op.setupId).toBe("s2");
      expect(op.title).not.toBe("");
    }
    const cut = newOp("cut", "op10", s1, ["gcode/a.nc", "gcode/b.nc"]);
    expect(cut.kind === "cut" && cut.file).toBe("gcode/a.nc");
    const adj = newOp("adjust", "op10", s2, []);
    expect(adj.kind === "adjust" && adj.changes[0]?.target).toBe("G55.Z");
  });

  it("adds a step at the end of its setup, not the end of the process", () => {
    const p = addOp(proc(), newOp("check", "op60", s1, []));
    expect(ids(p)).toEqual(["op10@s1", "op20@s1", "op30@s1", "op60@s1", "op40@s2", "op50@s2"]);
    const q = addOp(proc(), newOp("check", "op60", s1, []), 0);
    expect(q.ops[0]?.id).toBe("op60");
  });

  it("changing the kind keeps the id, title, setup and requirements", () => {
    const op = proc().ops[0]!;
    const c = changeKind({ ...op, requires: [{ kind: "homed" }] }, "check", s1, []);
    expect(c).toMatchObject({ id: "op10", title: "Clamp", kind: "check", setupId: "s1", requires: [{ kind: "homed" }] });
  });
});

describe("moving, duplicating, deleting", () => {
  it("moves within a setup by swapping, and across a setup edge by joining the next setup", () => {
    const p = proc();
    expect(ids(moveOp(p, 1, -1))).toEqual(["op20@s1", "op10@s1", "op30@s1", "op40@s2", "op50@s2"]);
    // op30 is last in setup 1: moving it down puts it in setup 2, same place in the order
    expect(ids(moveOp(p, 2, 1))).toEqual(["op10@s1", "op20@s1", "op30@s2", "op40@s2", "op50@s2"]);
    // op40 is first in setup 2: moving it up puts it in setup 1
    expect(ids(moveOp(p, 3, -1))).toEqual(["op10@s1", "op20@s1", "op30@s1", "op40@s1", "op50@s2"]);
    expect(moveOp(p, 0, -1)).toBe(p);
    expect(moveOp(p, 4, 1)).toBe(p);
  });

  it("drag and drop puts a step at an index, in a setup", () => {
    expect(ids(moveOpTo(proc(), 0, 3, "s2"))).toEqual(["op20@s1", "op30@s1", "op40@s2", "op10@s2", "op50@s2"]);
  });

  it("duplicates right after, with a new id; the original is untouched", () => {
    const p = proc();
    const d = duplicateOp(p, 1);
    expect(d.ops[2]).toMatchObject({ id: "op60", title: "Probe the top (copy)", kind: "probe" });
    expect(d.ops).toHaveLength(6);
    const copy = d.ops[2];
    if (copy?.kind !== "probe") throw new Error("expected probe");
    copy.outputs["x"] = "1";
    expect(p.ops[1]?.kind === "probe" && p.ops[1].outputs).toEqual({ top: "topZ" });
  });

  it("deleting a step drops requirements that pointed at it", () => {
    let p = proc();
    p = { ...p, ops: p.ops.map((o) => (o.id === "op30" ? { ...o, requires: [{ kind: "op_passed", op: "op20" }, { kind: "idle" }] } : o)) };
    const d = deleteOp(p, 1);
    expect(d.ops.map((o) => o.id)).toEqual(["op10", "op30", "op40", "op50"]);
    expect(d.ops.find((o) => o.id === "op30")?.requires).toEqual([{ kind: "idle" }]);
  });
});

describe("grouping", () => {
  it("groups contiguous steps by setup, in run order, with empty setups last", () => {
    const p = addSetup(proc());
    const g = groupSteps(p);
    expect(g.map((x) => [x.setupId, x.items.map((i) => i.index)])).toEqual([
      ["s1", [0, 1, 2]],
      ["s2", [3, 4]],
      ["setup3", []],
    ]);
    const bench = addOp(p, { ...newOp("manual", "op60", undefined, []), checklist: ["Deburr and bag"] });
    expect(groupSteps(bench).at(-2)).toMatchObject({ setupId: undefined, setup: undefined });
  });
});

describe("setups", () => {
  it("a new setup takes the next free WCS slot", () => {
    expect(addSetup(proc()).setups.at(-1)).toMatchObject({ id: "setup3", wcs: "G56", name: "Setup 3" });
  });

  it("renaming a setup's id keeps its steps; removing it leaves the steps outside any setup", () => {
    const p = replaceSetup(proc(), 1, { ...s2, id: "flip" });
    expect(p.ops.filter((o) => o.setupId === "flip").map((o) => o.id)).toEqual(["op40", "op50"]);
    const r = removeSetup(proc(), 1);
    expect(r.setups.map((s) => s.id)).toEqual(["s1"]);
    expect(r.ops.filter((o) => o.setupId === undefined).map((o) => o.id)).toEqual(["op40", "op50"]);
  });

  it("setups may share a WCS slot only if the later one zeroes it before its first cut (the server's rule)", () => {
    const shared = { ...proc(), setups: [s1, { ...s2, wcs: "G54" as const }] };
    // setup 2: flip (manual), measure; no cut, no zeroing
    expect(sharedWcs(shared)).toEqual([{ setupId: "s2", wcs: "G54", owner: "Vise", zeroed: false, cut: undefined }]);
    const withCut = addOp(shared, newOp("cut", "op60", { ...s2, wcs: "G54" }, ["gcode/op2.nc"]));
    expect(sharedWcs(withCut)[0]).toMatchObject({ zeroed: false, cut: "Run op2.nc" });
    expect(localProblems(withCut, ["gcode/op1.nc", "gcode/op2.nc"]).setups["s2"]?.[0]).toMatch(/^Shares G54 with Vise but never zeroes it before 'Run op2.nc'/);
    // a Z probe that zeroes G54 (or "wcs"), or an offset change on G54 / wcs, before the cut: allowed
    for (const zero of [{ ...newOp("probe", "op45", s2, []), params: { maxDepth: 20, zeroWcs: "G54" } }, { ...newOp("probe", "op45", s2, []), params: { maxDepth: 20, zeroWcs: "wcs" } }, { ...newOp("adjust", "op45", s2, []), changes: [{ target: "wcs.Z", expr: "-0.1", label: "z" }] }]) {
      const ok = addOp(shared, zero);
      expect(sharedWcs(addOp(ok, newOp("cut", "op60", s2, ["gcode/op2.nc"])))[0]?.zeroed).toBe(true);
    }
    // an inline plan with G10 L20 P1 (= G54) also counts
    const plan = { ...newOp("probe", "op45", s2, []), routine: undefined, params: undefined, plan: { title: "p", summary: "", steps: [{ description: "zero", gcode: ["G38.2 Z-10 F100", "G10 L20 P1 Z0"] }] } };
    expect(sharedWcs(addOp(shared, plan))[0]?.zeroed).toBe(true);
    expect(sharedWcs(proc())).toEqual([]);
  });
});

describe("values for expressions", () => {
  it("lists what earlier steps produce, as opId.name", () => {
    const refs = earlierValues(proc(), 4).map((v) => v.ref);
    expect(refs).toEqual(["op20.topZ", "op20.top"]);
    const later = earlierValues(addOp(proc(), newOp("adjust", "op60", s2, [])), 5).map((v) => v.ref);
    expect(later).toContain("op50.thickness");
  });

  it("a probe's own outputs can use its captures", () => {
    expect(ownValues(proc().ops[1]!).map((v) => v.ref)).toEqual(["topZ", "top"]);
    const align = newOp("align", "op60", s2, []);
    expect(ownValues(align).map((v) => v.ref)).toEqual(["h0", "h90", "h180", "h270", "magnitude", "angle"]);
  });

  it("finds opId.name references in an expression", () => {
    expect(exprRefs("-(op50.thickness - 6) / 2 + op20.top").map((r) => `${r.op}.${r.name}`)).toEqual(["op50.thickness", "op20.top"]);
  });
});

describe("problems", () => {
  it("local checks catch empty fields, next to the step", () => {
    let p = proc();
    p = { ...p, ops: p.ops.map((o): Op => (o.id === "op10" && o.kind === "manual" ? { ...o, checklist: ["", "ok"] } : o.id === "op30" && o.kind === "cut" ? { ...o, file: "gcode/nope.nc" } : o)) };
    const pr = localProblems(p, ["gcode/op1.nc"]);
    expect(pr.ops["op10"]).toEqual(["Checklist item 1 is empty."]);
    expect(pr.ops["op30"]).toEqual(['"gcode/nope.nc" isn\'t one of this Part\'s G-code files.']);
    expect(pr.ops["op20"]).toBeUndefined();
    expect(localProblems(emptyProcess("p", "x"), []).general).toEqual(["Add at least one step before saving."]);
    expect(problemCount(localProblems(proc(), ["gcode/op1.nc"]))).toBe(0);
  });

  it("maps the server's lines back to steps by id, then by number", () => {
    const body = [
      'Step 3 (op30) "Run op1.nc": The G-code file "x.nc" isn\'t in the Part (or isn\'t committed yet). Pick one of the Part\'s G-code files.',
      "Step 1 (op10): The title is empty. Give the step a short name.",
      'Step 5 "Measure": Measurement 1 "d" needs a tolerance.',
      'Setup 2 (s2) "Flipped": It uses G54, and so does setup 1 "Vise".',
      "Process: The process has no steps. Add at least one step.",
      "setups: Flipped shares G54 with Vise but never zeroes it before 'Face'. Add a probe step, or give Flipped its own WCS.",
      "Something else went wrong",
    ].join("\n");
    const pr = parseServerProblems(body, proc());
    expect(pr.ops["op30"]?.[0]).toMatch(/^The G-code file "x\.nc" isn't in the Part/);
    expect(pr.ops["op10"]).toEqual(["The title is empty. Give the step a short name."]);
    expect(pr.ops["op50"]).toEqual(['Measurement 1 "d" needs a tolerance.']);
    expect(pr.setups["s2"]).toEqual(['It uses G54, and so does setup 1 "Vise".', "Flipped shares G54 with Vise but never zeroes it before 'Face'. Add a probe step, or give Flipped its own WCS."]);
    expect(pr.general).toEqual(["The process has no steps. Add at least one step.", "Something else went wrong"]);
  });

  it("the dirty check ignores the version", () => {
    const p = proc();
    expect(sameProcess(p, { ...p, version: 9 })).toBe(true);
    expect(sameProcess(p, moveOp(p, 1, -1))).toBe(false);
  });
});
