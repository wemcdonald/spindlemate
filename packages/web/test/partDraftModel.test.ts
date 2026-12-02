import { describe, expect, it } from "vitest";
import { answerDraft, clock, deleteDraftOp, draftGroups, moveDraftOp, newDraftId, pendingOps, renameDraftOp, sourceCite } from "../src/components/part/draftModel.ts";
import { draftRepo } from "../src/components/part/__fixtures__/draftRepo.ts";
import { draftSession } from "../src/components/part/__fixtures__/draftSession.ts";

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
});

describe("draft edits", () => {
  it("groups the fixture drafts into setup cards, bench last", () => {
    expect(draftGroups(draftRepo).map((g) => [g.setupId, g.items.length])).toEqual([
      ["setup1", 3],
      ["setup2", 6],
      [undefined, 1],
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
    expect(d.questions).toEqual([]);
    const r = deleteDraftOp(draftRepo, draftRepo.ops.findIndex((x) => x.op.id === "op40"));
    expect(r.questions[0]?.opIds).toEqual(["op50"]);
  });

  it("answers clear the waiting marks; the recommended option isn't an answer", () => {
    expect([...pendingOps(draftRepo)]).toEqual(["op40", "op50"]);
    expect(draftRepo.questions[0]?.answer).toBeUndefined();
    const a = answerDraft(draftRepo, "q_wcs", "own");
    expect(a.questions[0]?.answer).toBe("own");
    expect(pendingOps(a).size).toBe(0);
  });
});

describe("newDraftId", () => {
  it("picks the newest draft that wasn't there before the request", () => {
    const drafts = { [draftRepo.id]: draftRepo, [draftSession.id]: draftSession };
    expect(newDraftId(new Set([draftRepo.id]), drafts)).toBe(draftSession.id);
    expect(newDraftId(new Set(), drafts)).toBe(draftSession.id); // created later
    expect(newDraftId(new Set(Object.keys(drafts)), drafts)).toBeUndefined();
  });
});
