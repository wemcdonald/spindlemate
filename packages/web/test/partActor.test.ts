import { describe, expect, it } from "vitest";
import type { Op, OpRecord, Run } from "@spindlemate/protocol";
import { actorInfo, actorOf, cleanStreak, isBenchOp, TRUST_AT } from "../src/components/part/actor.ts";

const base = { label: "Op", setupId: "s1", requires: [], passIf: [], notes: undefined };
const ops: Record<string, Op> = {
  cut: { ...base, id: "op10", title: "Face", kind: "cut", file: "a.nc", segment: undefined, expect: [] },
  probe: { ...base, id: "op20", title: "Probe", kind: "probe", routine: "probeZ", params: { maxDepth: 5 }, plan: undefined, outputs: {} },
  manual: { ...base, id: "op30", title: "Flip", kind: "manual", checklist: ["flip"] },
  measure: { ...base, id: "op40", title: "Measure", kind: "measure", features: [] },
  adjust: { ...base, id: "op50", title: "Lower Z", kind: "adjust", changes: [] },
  align: {
    ...base,
    id: "op60",
    title: "Align",
    kind: "align",
    measure: { routine: "rotaryRunout", params: undefined, plan: undefined },
    error: { magnitude: "1", angleDeg: undefined, unit: "mm" },
    instruction: "tap",
    present: undefined,
    maxRounds: 3,
  },
  checkHuman: { ...base, id: "op70", title: "Cable in?", kind: "check", question: "Is the cable in?", method: "human" },
  checkCamera: { ...base, id: "op80", title: "Chips clear?", kind: "check", question: "Chips clear?", method: "camera" },
};

describe("actorOf", () => {
  it("labels each kind: you do it, it runs, or it asks first", () => {
    expect(actorOf(ops.manual!)).toBe("you");
    expect(actorOf(ops.measure!)).toBe("you");
    expect(actorOf(ops.checkHuman!)).toBe("you");
    expect(actorOf(ops.cut!)).toBe("auto");
    expect(actorOf(ops.probe!)).toBe("asks");
    expect(actorOf(ops.adjust!)).toBe("asks");
    expect(actorOf(ops.align!)).toBe("asks");
    expect(actorOf(ops.checkCamera!)).toBe("asks");
  });

  it("bench work is a checklist outside every setup", () => {
    expect(isBenchOp({ ...(ops.manual as Op), setupId: undefined })).toBe(true);
    expect(isBenchOp(ops.manual!)).toBe(false);
    expect(isBenchOp({ ...(ops.cut as Op), setupId: undefined })).toBe(false);
  });
});

function rec(opId: string, at: number, over: Partial<OpRecord> = {}): OpRecord {
  return { opId, status: "passed", startedAt: at - 10, finishedAt: at, values: {}, measurements: [], rounds: [], offsetChanges: [], planIds: [], ran: undefined, gateResults: [], note: undefined, ...over };
}

function run(id: string, processId: string, pieces: OpRecord[][]): Run {
  return {
    id,
    partId: "p",
    processId,
    processVersion: 1,
    name: id,
    quantity: pieces.length,
    order: "piece_major",
    status: "active",
    cursor: undefined,
    pieces: pieces.map((ops, i) => ({ pieceNo: i + 1, label: undefined, status: "done", ops, notes: [] })),
    createdAt: 0,
    updatedAt: 0,
    opDurations: {},
  };
}

describe("cleanStreak", () => {
  it("counts clean passes in a row, newest first, across runs of the same process", () => {
    const runs = [
      run("r1", "p:main", [[rec("op20", 100)], [rec("op20", 200, { status: "overridden", note: "skip" })]]),
      run("r2", "p:main", [[rec("op20", 300)], [rec("op20", 400)], [rec("op20", 500)]]),
      run("r3", "other:main", [[rec("op20", 600, { status: "failed" })]]),
    ];
    expect(cleanStreak("op20", "p:main", runs)).toBe(3);
    expect(cleanStreak("op20", "other:main", runs)).toBe(0);
    expect(cleanStreak("op99", "p:main", runs)).toBe(0);
  });

  it("a failed gate or an out-of-tolerance measurement isn't clean; in-progress steps don't count", () => {
    const gateFail = rec("op20", 400, { gateResults: [{ label: "runout", ok: false, detail: "0.08" }] });
    const runs = [run("r", "p:main", [[rec("op20", 100)], [rec("op20", 200)], [gateFail], [rec("op20", 500)], [rec("op20", 600, { status: "running", finishedAt: undefined })]])];
    expect(cleanStreak("op20", "p:main", runs)).toBe(1);
    const off = rec("op40", 300, { measurements: [{ feature: "d", value: 6.1, nominal: 6, tolMinus: 0.02, tolPlus: 0.02, ok: false }] });
    expect(cleanStreak("op40", "p:main", [run("m", "p:main", [[rec("op40", 100)], [off]])])).toBe(0);
  });
});

describe("actorInfo", () => {
  it("shows the streak on Auto steps and, past the trust level, on Asks-first steps", () => {
    expect(actorInfo(ops.cut!, 0).label).toBe("Auto");
    expect(actorInfo(ops.cut!, 2).label).toBe("Auto ✓2");
    expect(actorInfo(ops.probe!, TRUST_AT - 1).label).toBe("Asks first");
    expect(actorInfo(ops.probe!, TRUST_AT).label).toBe(`Asks first ✓${TRUST_AT}`);
    expect(actorInfo(ops.probe!, TRUST_AT).title).toMatch(/isn't built yet/);
    expect(actorInfo(ops.manual!, 9)).toMatchObject({ label: "You", streak: 0 });
    expect(actorInfo(ops.measure!).title).toMatch(/type the values/);
  });
});
