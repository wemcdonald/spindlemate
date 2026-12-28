import { describe, expect, it } from "vitest";
import type { MeasureOp } from "@spindlemate/protocol";
import { answerDraft, blankHint, clock, deleteDraftOp, draftGroups, editDraftFeature, featureBlanks, hasBlanks, moveDraftOp, newDraftId, pendingOps, renameDraftOp, sourceCite } from "../src/components/part/draftModel.ts";
import { draftRepo } from "../src/components/part/__fixtures__/draftRepo.ts";
import { draftSession, draftSessionMeasured } from "../src/components/part/__fixtures__/draftSession.ts";

// The fixtures are the server drafters' real output (packages/server/test/fixtures/dump-web-drafts.ts).

describe("source cites", () => {
  it("README lines, files, headers, session times", () => {
    expect(sourceCite({ kind: "readme", path: "README.md", line: 12, at: undefined, text: "Clamp it" })).toEqual({ text: "README:12", title: 'README.md line 12: "Clamp it"' });
    expect(sourceCite({ kind: "readme", path: "docs/RUNBOOK.md", line: undefined, at: undefined, text: undefined }).text).toBe("RUNBOOK");
    expect(sourceCite({ kind: "file", path: "gcode/probe-corner.nc", line: undefined, at: undefined, text: undefined }).text).toBe("probe-corner.nc");
    expect(sourceCite({ kind: "header", path: "gcode/op1.nc", line: undefined, at: undefined, text: undefined }).text).toBe("op1.nc header");
    const at = new Date(2026, 11, 1, 10, 5).getTime();
    expect(sourceCite({ kind: "session", path: undefined, line: undefined, at, text: undefined }).text).toBe("10:05");
    expect(clock(new Date(2026, 11, 1, 9, 8).getTime())).toBe("09:08");
    expect(sourceCite({ kind: "user", path: undefined, line: undefined, at: undefined, text: undefined }).text).toBe("you");
  });

  it("cites the real drafts: README lines for the repo, clock times for the session", () => {
    expect(draftRepo.ops.map((d) => (d.source[0] ? sourceCite(d.source[0]).text : ""))).toEqual(["README:12", "README:13", "README:14", "README:15", "README:16", "README:16", "README:17", "README:17", "README:17", "README:18"]);
    expect(draftSession.ops.map((d) => (d.source[0] ? sourceCite(d.source[0]).text : ""))).toEqual(["09:58", "10:05", "10:12", "10:37", "10:46", "10:48", "10:58", "11:00"]);
  });
});

describe("draft edits", () => {
  it("groups the drafts into setup cards", () => {
    expect(draftGroups(draftRepo).map((g) => [g.setupId, g.items.length])).toEqual([
      ["setup1", 3],
      ["setup2", 7],
    ]);
    expect(draftGroups(draftSession).map((g) => g.items.length)).toEqual([3, 5]);
  });

  it("renaming a guess makes it a step; an empty or unchanged name does nothing", () => {
    const i = draftSession.ops.findIndex((d) => d.guess);
    const r = renameDraftOp(draftSession, i, "Flip onto soft jaws");
    expect(r.ops[i]).toMatchObject({ guess: false, op: { title: "Flip onto soft jaws" } });
    expect(draftSession.ops[i]?.guess).toBe(true);
    expect(renameDraftOp(draftSession, i, "  ")).toBe(draftSession);
    expect(renameDraftOp(draftRepo, 0, draftRepo.ops[0]!.op.title)).toBe(draftRepo);
  });

  it("moves keep each step's sources; across a setup edge the step changes setup", () => {
    const m = moveDraftOp(draftRepo, 1, -1);
    expect(m.ops.map((d) => d.op.id).slice(0, 3)).toEqual(["op20", "op10", "op30"]);
    expect(m.ops[0]?.source).toBe(draftRepo.ops[1]?.source);
    const edge = moveDraftOp(draftRepo, 2, 1);
    expect(edge.ops[2]?.op).toMatchObject({ id: "op30", setupId: "setup2" });
    expect(moveDraftOp(draftRepo, 0, -1)).toBe(draftRepo);
  });

  it("deleting a step drops a question that was only about it", () => {
    const i = draftSession.ops.findIndex((d) => d.op.id === "op70");
    const d = deleteDraftOp(draftSession, i);
    expect(d.ops.some((x) => x.op.id === "op70")).toBe(false);
    expect(d.questions.map((q) => q.id)).toEqual(["q-wcs-g54"]);
    const r = deleteDraftOp(draftRepo, draftRepo.ops.findIndex((x) => x.op.id === "op60"));
    expect(r.questions[0]?.opIds).toEqual(["op50", "op80", "op90"]);
  });

  it("answers clear the waiting marks; the recommended option isn't an answer", () => {
    expect([...pendingOps(draftRepo)]).toEqual(["op50", "op60", "op80", "op90"]);
    expect(draftRepo.questions[0]?.answer).toBeUndefined();
    const a = answerDraft(draftRepo, "q-wcs-g54", "own_wcs");
    expect(a.questions[0]?.answer).toBe("own_wcs");
    expect(pendingOps(a).size).toBe(0);
  });
});

describe("measure blanks (\"I measured the part\")", () => {
  const i = draftSessionMeasured.ops.findIndex((d) => d.op.kind === "measure");
  const m = draftSessionMeasured.ops[i]!.op as MeasureOp;

  it("the drafter's measure step has ___ blanks: what you measured, and what to expect", () => {
    expect(featureBlanks(m.features[0]!)).toEqual({ where: true, nominal: true });
    expect(hasBlanks(m)).toBe(true);
    expect(blankHint(m.features[0]!.where)).toBe("what you measured before changing Z at 10:58");
    expect(hasBlanks(draftRepo.ops.find((d) => d.op.kind === "measure")!.op)).toBe(false);
  });

  it("filling them in edits that measurement only", () => {
    const d = editDraftFeature(draftSessionMeasured, i, 0, { where: "thickness at the corners, calipers" });
    const d2 = editDraftFeature(d, i, 0, { nominal: 6 });
    const f = (d2.ops[i]!.op as MeasureOp).features[0]!;
    expect(f).toMatchObject({ name: "thickness", where: "thickness at the corners, calipers", nominal: 6, tolMinus: 0.02, tolPlus: 0.02 });
    expect(hasBlanks(d2.ops[i]!.op)).toBe(false);
    expect(d2.ops.filter((_, k) => k !== i)).toEqual(draftSessionMeasured.ops.filter((_, k) => k !== i));
    expect(editDraftFeature(d2, i, 0, { nominal: 6 })).toBe(d2);
    expect(editDraftFeature(d2, 0, 0, { nominal: 6 })).toBe(d2); // not a measure step
  });
});

describe("newDraftId", () => {
  it("picks the newest draft that wasn't there before the request", () => {
    const later = { ...draftSession, createdAt: draftRepo.createdAt + 1 };
    const drafts = { [draftRepo.id]: draftRepo, [later.id]: later };
    expect(newDraftId(new Set([draftRepo.id]), drafts)).toBe(later.id);
    expect(newDraftId(new Set(), drafts)).toBe(later.id);
    expect(newDraftId(new Set(Object.keys(drafts)), drafts)).toBeUndefined();
  });
});
