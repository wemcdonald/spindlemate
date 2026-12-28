import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AdjustOp, CutOp, MeasureOp, ProbeOp } from "@spindlemate/protocol";
import { analyzeGcode } from "../src/analyze.js";
import { Library } from "../src/library.js";
import { Store } from "../src/store.js";
import { applyAnswer, clock, draftIssues, syncDerived } from "../src/onboarding/draftModel.js";
import { libraryLookup } from "../src/onboarding/service.js";
import { draftFromSession } from "../src/onboarding/sessionDraft.js";
import { defaultSpan, sessionTimeline, toSessionItems } from "../src/onboarding/timeline.js";
import { addM4Files, at, Journal, m4Journal } from "./fixtures/m4-session.js";

function rig() {
  const store = new Store(":memory:");
  const library = new Library(store.db, mkdtempSync(join(tmpdir(), "mc-lib-")), analyzeGcode);
  const files = addM4Files(library);
  const j = m4Journal(files);
  const entries = sessionTimeline(j.rows, { library: libraryLookup(library) });
  return { store, library, files, j, entries };
}

const row = (e: { at: number; kind: string; text: string; detail: string | undefined; minor: boolean; flagged: boolean }) =>
  `${clock(e.at)} ${e.kind}${e.minor ? " (minor)" : ""}${e.flagged ? " (flagged)" : ""}: ${e.text}${e.detail ? ` · ${e.detail}` : ""}`;

describe("sessionTimeline: the M4 story", () => {
  it("groups jogs, greys reads, calls out the gap, flags the hand-typed offset, attributes plan commands to the plan", () => {
    const { entries } = rig();
    expect(entries.map(row)).toEqual([
      "09:58 home: Homed",
      "10:01 jog (minor): 12 jog moves",
      "10:05 probe: Corner probe, front-left + top · G54 X -150.00 → -160.40 Y -100.00 → -110.62 Z -10.00 → -12.75",
      "10:12 file: Played bracket-op1-face-profile.nc · 24 min · T1, swapped to T3 at 10:27",
      "10:37 mdi: MDI G53 G0 Z-3 · park",
      "10:37 gap: 9 min, no commands",
      "10:46 probe: Z probe, top · G54 Z -12.75 → -16.80",
      "10:48 file: Played bracket-op2-flip-face.nc · 9 min · T1",
      "10:57 read (minor): MDI $# · read only",
      "10:58 offset (flagged): MDI G10 L20 P0 Z-0.15 · G54 Z -16.80 → -16.95 · lowered by hand",
      "11:00 file: Played bracket-op2-flip-face.nc again · 3 min · T1 · at the lowered Z",
      "11:05 file: Played bracket-op1-face-profile.nc again · 24 min · T1, swapped to T3 at 11:20 · piece 2?",
    ]);
    expect(entries.map((e) => e.id)).toEqual(entries.map((_, i) => `s${i}`));
    // The wire form has no internal data.
    expect(Object.keys(toSessionItems(entries)[0]!).sort()).toEqual(["at", "detail", "flagged", "id", "kind", "minor", "text"]);
  });

  it("default span: from the home to just before the first file is played a second time (piece 2)", () => {
    const { entries } = rig();
    const span = defaultSpan(entries)!;
    expect(span.from).toBe(at(9, 58));
    expect(span.to).toBe(at(11, 3)); // op2 again ended 11:03; op1 again starts 11:05
  });

  it("starts the span after a long idle when there's no home, and doesn't call a running job a gap", () => {
    const j = new Journal();
    j.cmd(at(7, 0), "G0 X1");
    j.cmd(at(10, 0), "G0 X2"); // 3 h later: a new session
    j.cmd(at(10, 1), "play /sd/gcodes/long.nc");
    j.add(at(10, 31), "server", "notify", { level: "success", title: "Job finished", body: "/sd/gcodes/long.nc" });
    j.cmd(at(10, 32), "G0 X3");
    const entries = sessionTimeline(j.rows);
    expect(entries.map((e) => e.kind)).toEqual(["mdi", "gap", "mdi", "file", "mdi"]);
    expect(entries[1]!.text).toBe("3 h 0 min, no commands");
    expect(defaultSpan(entries)!.from).toBe(at(10, 0));
    // A job with no recorded end or estimate covers the time until the next row, not after it.
    const k = new Journal().cmd(at(8, 0), "play /sd/gcodes/unknown.nc").cmd(at(8, 20), "G0 X1").cmd(at(8, 30), "G0 X2");
    expect(sessionTimeline(k.rows).map((e) => e.kind)).toEqual(["file", "mdi", "gap", "mdi"]);
  });

  it("joins a typed probe with its zero (not flagged), and represents tool changes and M491", () => {
    const j = new Journal();
    j.cmd(at(9, 0), "G38.2 Z-10 F100");
    j.cmd(at(9, 0, 10), "G10 L20 P0 Z0");
    j.cmd(at(9, 1), "M6 T3");
    j.cmd(at(9, 2), "M491");
    j.add(at(9, 3), "server", "offset.change", { id: "u", ts: at(9, 3), diffs: [{ target: "G54.X", before: 1, after: 2 }], cause: { kind: "unexplained" }, undoable: true });
    const e = sessionTimeline(j.rows);
    expect(e.map(row)).toEqual([
      "09:00 probe: Typed probe G38.2 Z-10 F100",
      "09:01 toolchange: Tool change to T3 · MDI M6 T3",
      "09:02 toolchange: Measured the tool length by hand (M491) · MDI M491",
      "09:03 offset: Offset changed outside this controller · G54 X 1.00 → 2.00",
    ]);
    expect(e[0]!.data).toMatchObject({ kind: "probe", lines: ["G38.2 Z-10 F100", "G10 L20 P0 Z0"] });
  });
});

describe("draftFromSession: the M4 story", () => {
  it("drafts 8 steps in two setups: load, corner probe, cut | flip (guess), Z probe, cut, ?, cut again", () => {
    const { entries } = rig();
    const x = draftFromSession(entries, defaultSpan(entries)!);
    const d = x.draft;
    expect(d.origin).toEqual({ kind: "session", from: at(9, 58), to: at(11, 3) });
    expect(d.name).toBe("Bracket");
    expect(d.setups.map((s) => [s.id, s.wcs])).toEqual([
      ["setup1", "G54"],
      ["setup2", "G54"],
    ]);
    expect(d.ops.map((o) => [o.op.id, o.op.setupId, o.op.kind, o.op.title, o.guess])).toEqual([
      ["op10", "setup1", "manual", "Load and clamp the stock", false],
      ["op20", "setup1", "probe", "Corner probe, front-left + top", false],
      ["op30", "setup1", "cut", "Face and profile", false],
      ["op40", "setup2", "manual", "Flip the part", true],
      ["op50", "setup2", "probe", "Z probe, top", false],
      ["op60", "setup2", "cut", "Face", false],
      ["op70", "setup2", "manual", "Lower Z 0.15 mm (where from?)", true],
      ["op80", "setup2", "cut", "Face again at the lowered Z", false],
    ]);
    expect(d.ops[3]!.op.notes).toBe("Z parked, 9 min gap, then a new zero.");
    expect((d.ops[2]!.op as CutOp).file).toBe("gcode/bracket-op1-face-profile.nc");
    expect(d.ops[2]!.op.notes).toBe("T1, then T3 at a tool-change prompt.");
    expect(d.ops[2]!.op.requires).toEqual([{ kind: "idle" }, { kind: "homed" }, { kind: "op_passed", op: "op20" }]);
    expect(d.leftOut).toEqual(["12 jog moves", "a $# read"]);
    expect(d.timeline).toHaveLength(entries.length);
    expect(d.selection).toEqual({ from: at(9, 58), to: at(11, 3) });
    for (const o of d.ops) expect(o.source[0]).toMatchObject({ kind: "session", at: expect.any(Number) });
  });

  it("copies the probe plans step for step, with captures on the G38 steps", () => {
    const { entries } = rig();
    const d = draftFromSession(entries, defaultSpan(entries)!).draft;
    const corner = (d.ops[1]!.op as ProbeOp).plan!;
    expect(corner.steps).toHaveLength(14);
    expect(corner.steps.filter((s) => s.capture).map((s) => s.capture)).toEqual([
      { kind: "probe", name: "probe_z", axis: "z" },
      { kind: "probe", name: "probe_x", axis: "x" },
      { kind: "probe", name: "probe_y", axis: "y" },
    ]);
    expect((d.ops[4]!.op as ProbeOp).plan!.steps.map((s) => s.gcode.join(" "))).toContain("G10 L20 P0 Z0");
  });

  it("remembers the library file of each cut so save can copy it", () => {
    const { entries, files } = rig();
    const x = draftFromSession(entries, defaultSpan(entries)!);
    expect(x.ctx.files).toEqual({
      "gcode/bracket-op1-face-profile.nc": { kind: "library", libraryId: files.op1.id, md5: files.op1.md5, name: files.op1.name, rewrite: undefined },
      "gcode/bracket-op2-flip-face.nc": { kind: "library", libraryId: files.op2.id, md5: files.op2.md5, name: files.op2.name, rewrite: undefined },
    });
  });

  it("asks where the hand-typed 0.15 came from, and about the shared G54 (setup 2 re-zeroes it)", () => {
    const { entries } = rig();
    const d = draftFromSession(entries, defaultSpan(entries)!).draft;
    expect(d.questions.map((q) => [q.text, q.recommended, q.opIds])).toEqual([
      ["At 10:58 you lowered Z by 0.15 mm by hand. Where did 0.15 come from?", "measured", ["op70"]],
      expect.arrayContaining([expect.stringMatching(/^Both setups zero on G54/), "restore"]),
    ]);
    expect(d.questions[0]!.options.map((o) => [o.id, o.label])).toEqual([
      ["measured", "I measured the part"],
      ["fixed", "It's the same every time"],
      ["once", "Only this once"],
    ]);
    expect(draftIssues(d)).toEqual([]);
  });
});

describe("draftAnswer transforms (where did 0.15 come from?)", () => {
  const fresh = () => {
    const { entries } = rig();
    const x = draftFromSession(entries, defaultSpan(entries)!);
    return { x, qid: x.draft.questions[0]!.id };
  };

  it("measured -> a measure op (feature to name) + an adjust worked out from it; save is blocked until the expected value is filled", () => {
    const { x, qid } = fresh();
    applyAnswer(x, qid, "measured");
    const ops = x.draft.ops.map((o) => o.op);
    expect(ops.map((o) => o.id)).toEqual(["op10", "op20", "op30", "op40", "op50", "op60", "op70", "op75", "op80"]);
    const m = ops[6] as MeasureOp;
    const a = ops[7] as AdjustOp;
    expect(m).toMatchObject({ kind: "measure", title: "Measure thickness", features: [{ name: "thickness", nominal: 0 }] });
    expect(a).toMatchObject({ kind: "adjust", title: "Lower Z by what's over", changes: [{ target: "wcs.Z", expr: "-(op70.thickness - 0)" }] });
    expect(x.draft.questions[0]).toMatchObject({ answer: "measured", opIds: ["op70", "op75"] });
    expect(syncDerived(x)).toEqual([expect.stringMatching(/^Op 70 \(Measure thickness\): say what you measure and what it should be/)]);
    // The person fills in the blanks in the step editor; the adjust follows the expected value.
    x.draft.ops[6]!.op = { ...m, features: [{ ...m.features[0]!, nominal: 6, where: "thickness, middle of the part" }] };
    expect(syncDerived(x)).toEqual([]);
    expect((x.draft.ops[7]!.op as AdjustOp).changes[0]!.expr).toBe("-(op70.thickness - 6)");
    expect(draftIssues(x.draft)).toEqual([]);
  });

  it("fixed -> one constant adjust; once -> dropped and listed as left out; answers can be changed", () => {
    const { x, qid } = fresh();
    applyAnswer(x, qid, "fixed");
    expect(x.draft.ops[6]!.op).toMatchObject({ id: "op70", kind: "adjust", title: "Lower Z 0.15 mm", changes: [{ target: "wcs.Z", expr: "-0.15" }] });
    expect(x.draft.ops).toHaveLength(8);
    applyAnswer(x, qid, "once");
    expect(x.draft.ops.map((o) => o.op.id)).toEqual(["op10", "op20", "op30", "op40", "op50", "op60", "op80"]);
    expect(x.draft.leftOut).toContain("the Z change at 10:58 (only that once)");
    applyAnswer(x, qid, "measured");
    expect(x.draft.ops.map((o) => o.op.id)).toEqual(["op10", "op20", "op30", "op40", "op50", "op60", "op70", "op75", "op80"]);
    expect(x.draft.leftOut).not.toContain("the Z change at 10:58 (only that once)");
    applyAnswer(x, qid, "fixed");
    expect(x.draft.ops.filter((o) => o.op.id === "op75")).toHaveLength(0);
    expect(draftIssues(x.draft)).toEqual([]);
  });

  it("rejects unknown questions and options", () => {
    const { x, qid } = fresh();
    expect(() => applyAnswer(x, "nope", "fixed")).toThrow(/No question/);
    expect(() => applyAnswer(x, qid, "maybe")).toThrow(/not an answer/);
  });

  it("a span of just piece 2's first file drafts a single setup with no questions", () => {
    const { entries } = rig();
    const x = draftFromSession(entries, { from: at(11, 4), to: at(11, 40) });
    expect(x.draft.ops.map((o) => o.op.kind)).toEqual(["manual", "cut"]);
    expect(x.draft.questions).toEqual([]);
  });
});
