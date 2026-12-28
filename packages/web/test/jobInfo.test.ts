import { describe, expect, it } from "vitest";
import type { HumanRequest, JobState, LibraryFile, Op, Process, Run, Traveler } from "@spindlemate/protocol";
import { fmtMinutes, loadedFile, nextHumanStep, setupPills, toolsText } from "../src/components/job/jobInfo.ts";

const idle: JobState = { phase: "idle", path: undefined, libraryId: undefined, upload: undefined, message: undefined, startedAt: undefined, endedAt: undefined };
const lib = (id: string, name: string): LibraryFile => ({ id, name, size: 10, md5: "x", addedAt: 0, stats: undefined });

describe("loaded file", () => {
  const library = [lib("a", "a.nc"), lib("b", "b.nc")];
  it("the running job's file wins over the preview", () => {
    expect(loadedFile({ ...idle, phase: "running", libraryId: "a", path: "/sd/gcodes/a.nc" }, "b", library)).toMatchObject({ name: "a.nc", active: true });
  });
  it("an SD job without a library file is named from its path", () => {
    expect(loadedFile({ ...idle, phase: "paused", path: "/sd/gcodes/x/plate.nc" }, undefined, library)).toMatchObject({ name: "plate.nc", file: undefined, active: true });
  });
  it("else the previewed file, else nothing", () => {
    expect(loadedFile({ ...idle, phase: "done", libraryId: "a" }, "b", library)).toMatchObject({ name: "b.nc", active: false });
    expect(loadedFile(idle, undefined, library)).toBeUndefined();
    expect(loadedFile(idle, "gone", library)).toBeUndefined();
  });
});

describe("formatting", () => {
  it("minutes", () => {
    expect(fmtMinutes(20)).toBe("<1 min");
    expect(fmtMinutes(24 * 60)).toBe("~24 min");
    expect(fmtMinutes(102 * 60)).toBe("~1 h 42 min");
    expect(fmtMinutes(undefined)).toBe("");
  });
  it("tools", () => {
    expect(toolsText([])).toBeUndefined();
    expect(toolsText([1, 3])).toBe("T1 · T3");
    expect(toolsText([1, 2, 3, 4, 5])).toBe("T1 · T2 · T3 +2");
  });
});

// a two-setup process: cut, flip (you), probe, face, measure (you)
function op(id: string, kind: Op["kind"], setupId: string, title: string): Op {
  const base = { id, label: id, title, setupId, requires: [], passIf: [], notes: undefined };
  switch (kind) {
    case "cut":
      return { ...base, kind, file: `${id}.nc`, segment: undefined, expect: [] };
    case "manual":
      return { ...base, kind, checklist: [] };
    case "measure":
      return { ...base, kind, features: [] };
    case "probe":
      return { ...base, kind, routine: undefined, params: undefined, plan: undefined, outputs: {} };
    default:
      return { ...base, kind: "check", question: "?", method: "human" };
  }
}
const setup = (id: string, name: string) => ({ id, name, fixtureId: undefined, wcs: "G54" as const, stock: undefined, clearanceZ: undefined, model: undefined });
const process: Process = {
  id: "p",
  partId: "part",
  name: "Bracket",
  version: 1,
  setups: [setup("s1", "Vise"), setup("s2", "Setup 2: flipped")],
  ops: [op("o1", "cut", "s1", "Profile"), op("o2", "manual", "s2", "Flip onto the parallels"), op("o3", "probe", "s2", "Probe the top"), op("o4", "cut", "s2", "Face"), op("o5", "measure", "s2", "Measure thickness")],
};
const rec = (opId: string, status: Traveler["ops"][number]["status"], startedAt?: number) => ({
  opId,
  status,
  startedAt,
  finishedAt: undefined,
  values: {},
  measurements: [],
  rounds: [],
  offsetChanges: [],
  planIds: [],
  ran: undefined,
  gateResults: [],
  note: undefined,
});
function run(cursorOp: string, ops: ReturnType<typeof rec>[], durations: Record<string, number> = {}): Run {
  return {
    id: "r",
    partId: "part",
    processId: "p",
    processVersion: 1,
    name: "run",
    quantity: 8,
    order: "piece_major",
    status: "active",
    cursor: { piece: 3, opId: cursorOp },
    pieces: [
      { pieceNo: 1, label: undefined, status: "done", ops: [], notes: [] },
      { pieceNo: 2, label: undefined, status: "done", ops: [], notes: [] },
      { pieceNo: 3, label: undefined, status: "in_progress", ops, notes: [] },
    ],
    createdAt: 0,
    updatedAt: 0,
    opDurations: durations,
  };
}

describe("Part run", () => {
  it("setup pills: before the cursor's setup done, its setup current", () => {
    const pills = setupPills(run("o4", [rec("o1", "passed"), rec("o4", "running")]), process);
    expect(pills).toEqual([
      { id: "s1", label: "Setup 1 · Vise", state: "done" },
      { id: "s2", label: "Setup 2: flipped", state: "current" },
    ]);
  });

  it("you next: the next human step after the cursor, with the time until it", () => {
    const now = 1_000_000;
    const r = run("o4", [rec("o4", "running", now - 60_000)], { o4: 10 * 60_000, o5: 120_000 });
    // 10 min face, 1 min in: 9 min until the measure
    expect(nextHumanStep(r, process, [], now)).toEqual({ title: "Measure thickness", now: false, inMs: 9 * 60_000 });
  });

  it("no time when a step in between has no timing yet", () => {
    const r = run("o3", [rec("o3", "running", 0)], { o3: 30_000 });
    expect(nextHumanStep(r, process, [], 0)).toEqual({ title: "Measure thickness", now: false, inMs: undefined });
  });

  it("wraps to the next piece's first human step", () => {
    const r = run("o5", [rec("o5", "passed")], {});
    expect(nextHumanStep(r, process, [], 0)?.title).toBe("Flip onto the parallels");
  });

  it("an open request means the person is needed now", () => {
    const req: HumanRequest = { kind: "measure", runId: "r", piece: 3, opId: "o5", features: [] };
    expect(nextHumanStep(run("o5", []), process, [req], 0)).toEqual({ title: "Measure thickness", now: true, inMs: 0 });
    const start: HumanRequest = { kind: "start_op", runId: "r", piece: 3, opId: "o4", title: "Face", blockedBy: [] };
    expect(nextHumanStep(run("o4", []), process, [start], 0)).toMatchObject({ title: "Face", now: true });
  });

  it("a human step that's live at the cursor is now", () => {
    expect(nextHumanStep(run("o2", [rec("o2", "awaiting_human")]), process, [], 0)).toEqual({ title: "Flip onto the parallels", now: true, inMs: 0 });
  });
});
