import type { Gate, HumanRequest, Requirement, Op, OpRecord, PartDetail, Process, Run, Setup, Traveler } from "@spindlemate/protocol";
import { handleProjectMessage, useProjectStore } from "../../../projectStore.ts";

/** Dev fixture: a realistic menorah-insert run (9 pieces, 8 ops incl. align). No server needed. */

const MIN = 60_000;
const t0 = Date.now() - 4 * 60 * MIN;

const base = { setupId: undefined as string | undefined, requires: [] as Requirement[], passIf: [] as Gate[], notes: undefined as string | undefined };

const setups: Setup[] = [
  { id: "s1", name: "Setup 1 · chuck", fixtureId: "rotary-chuck", wcs: "G54", stock: { kind: "cylinder", axis: "a", diameter: 31.75, length: 120, origin: { x: 0, y: 0, z: 0 } }, clearanceZ: 25, model: undefined },
  { id: "s2", name: "Setup 2 · rotary", fixtureId: "rotary-chuck", wcs: "G55", stock: { kind: "cylinder", axis: "a", diameter: 32.51, length: 120, origin: { x: 0, y: 0, z: 0 } }, clearanceZ: undefined, model: undefined },
];

const ops: Op[] = [
  {
    ...base, id: "op10", label: "Op 10", title: "Chuck bar straight", kind: "align", setupId: "s1",
    measure: { routine: "bar_runout", params: undefined, plan: undefined },
    error: { magnitude: "runout", angleDeg: "high_angle", unit: "mm" },
    instruction: "Tap the {angle}° side by about {amount} mm", present: "G0 A{angle}", maxRounds: 6,
    passIf: [{ label: "runout ≤ 0.05 mm", expr: "runout <= 0.05" }],
  },
  { ...base, id: "op20", label: "Op 20", title: "Setup 1 · dish + hole", kind: "cut", setupId: "s1", file: "gcode/menorah-setup1-dish-hole.nc", segment: undefined, expect: [] },
  {
    ...base, id: "op30", label: "Op 30", title: "Probe axis + X0", kind: "probe", setupId: "s2", routine: "bar_axis", params: undefined, plan: undefined,
    outputs: { axis_z: "cap.z" }, passIf: [{ label: "error ≤ 0.2 mm", expr: "err <= 0.2" }],
  },
  { ...base, id: "op40", label: "Op 40", title: "Setup 2 · rough", kind: "cut", setupId: "s2", file: "gcode/menorah-setup2-probe.nc", segment: undefined, expect: [] },
  {
    ...base, id: "op50", label: "Op 50", title: "Stem Ø rough", kind: "measure", setupId: "s2",
    features: [{ name: "Stem Ø rough", where: "stem Ø, 13–16 mm from the free end", nominal: 20.6, tolMinus: 0.05, tolPlus: 0.05, unit: "mm" }],
  },
  { ...base, id: "op60", label: "Op 60", title: "Finish bias", kind: "adjust", setupId: "s2", changes: [{ target: "finish allowance", expr: "-(op50.stem_d - 20.6)/2", label: "Finish allowance" }] },
  { ...base, id: "op70", label: "Op 70", title: "Setup 2 · finish", kind: "cut", setupId: "s2", file: "gcode/menorah-setup2-v3.nc", segment: undefined, expect: [{ name: "Stem Ø", where: "stem Ø", nominal: 20, tolMinus: 0.02, tolPlus: 0.02, unit: "mm" }] },
  {
    ...base, id: "op80", label: "Op 80", title: "Stem Ø finish", kind: "measure", setupId: "s2",
    features: [{ name: "Stem Ø", where: "stem Ø, 13–16 mm from the free end", nominal: 20, tolMinus: 0.02, tolPlus: 0.02, unit: "mm" }],
  },
];

export const demoProcess: Process = { id: "proc_menorah", partId: "part_menorah", name: "Menorah insert", version: 3, setups, ops };

function rec(opId: string, startMin: number, durMs: number, over: Partial<OpRecord> = {}): OpRecord {
  return {
    opId, status: "passed", startedAt: t0 + startMin * MIN, finishedAt: t0 + startMin * MIN + durMs,
    values: {}, measurements: [], rounds: [], offsetChanges: [], planIds: [], ran: undefined, gateResults: [], note: undefined, ...over,
  };
}

function meas(feature: string, value: number, nominal: number, tol: number) {
  return { feature, value, nominal, tolMinus: tol, tolPlus: tol, ok: Math.abs(value - nominal) <= tol + 1e-9 };
}

const MD5 = ["3f9a1c7be2d04a6f8b1e5c2d9a07b413", "a81d44e09f6c2b73d5e8014cb7a9f2e6", "c27e90b5d13fa84e6b0a39d7c5e1f842"];

function donePiece(n: number, tune: { err: number; taps: number; rough: number; fin: number; bias: number | undefined }): Traveler {
  const s = (n - 1) * 62;
  const rounds = Array.from({ length: tune.taps + 1 }, (_, i) => ({
    ts: t0 + s * MIN + i * 3000, magnitude: i === tune.taps ? tune.err : tune.err + (tune.taps - i) * 0.12, angleDeg: 40 + i * 9, instruction: `Tap the ${40 + i * 9}° side by about ${(0.1 + (tune.taps - i) * 0.05).toFixed(2)} mm`,
  }));
  return {
    pieceNo: n, label: `bar ${n}`, status: "done", notes: n === 1 ? ["Bar measured Ø32.51 vs CAM 31.75. Preflight added one entry layer."] : [],
    ops: [
      rec("op10", s, 70_000, { rounds, values: { runout: tune.err }, gateResults: [{ label: "runout ≤ 0.05 mm", ok: true, detail: `${tune.err.toFixed(2)}` }] }),
      rec("op20", s + 2, 14 * MIN + n * 1000, { ran: { path: "gcode/menorah-setup1-dish-hole.nc", md5: MD5[0] ?? "", commit: "9be41a07c3d" }, values: { TLO: 10.569 } }),
      rec("op30", s + 17, 52_000, { values: { axis_z: -58.214 + n * 0.003, err: 0.04 + n * 0.01 }, planIds: [`plan_${n}`] }),
      rec("op40", s + 19, 21 * MIN + 40_000, { ran: { path: "gcode/menorah-setup2-probe.nc", md5: MD5[1] ?? "", commit: "9be41a07c3d" } }),
      rec("op50", s + 42, 90_000, { measurements: [meas("Stem Ø rough", tune.rough, 20.6, 0.05)], gateResults: [{ label: "within ±0.05", ok: Math.abs(tune.rough - 20.6) <= 0.05, detail: tune.rough.toFixed(2) }] }),
      rec("op60", s + 44, 6000, { status: "passed", offsetChanges: tune.bias === undefined ? [] : [`oc_${n}_1`], values: tune.bias === undefined ? {} : { bias: tune.bias } }),
      rec("op70", s + 45, 15 * MIN + 30_000, { ran: { path: "gcode/menorah-setup2-v3.nc", md5: MD5[2] ?? "", commit: "9be41a07c3d" } }),
      rec("op80", s + 61, 80_000, {
        status: Math.abs(tune.fin - 20) <= 0.02 ? "passed" : "overridden",
        measurements: [meas("Stem Ø", tune.fin, 20, 0.02)],
        note: Math.abs(tune.fin - 20) <= 0.02 ? undefined : "Overridden: 0.13 under; T2 deeper than commanded. Bias applied from #2.",
      }),
    ],
  };
}

const piece4: Traveler = {
  pieceNo: 4, label: "bar 4", status: "in_progress", notes: [],
  ops: [
    rec("op10", 186, 0, {
      status: "awaiting_human", finishedAt: undefined,
      rounds: [
        { ts: t0 + 186 * MIN, magnitude: 0.31, angleDeg: 40, instruction: "Tap the 40° side by about 0.30 mm" },
        { ts: t0 + 187 * MIN, magnitude: 0.12, angleDeg: 52, instruction: "Tap the 52° side by about 0.10 mm" },
        { ts: t0 + 188 * MIN, magnitude: 0.07, angleDeg: 61, instruction: "Tap the 61° side by about 0.05 mm" },
      ],
    }),
  ],
};

const queued = (n: number): Traveler => ({ pieceNo: n, label: undefined, status: "pending", ops: [], notes: [] });

export const demoRun: Run = {
  id: "run_menorah9", partId: "part_menorah", processId: demoProcess.id, processVersion: 3, name: "Menorah insert × 9",
  quantity: 9, order: "piece_major", status: "active", cursor: { piece: 4, opId: "op10" }, createdAt: t0, updatedAt: Date.now(),
  pieces: [
    donePiece(1, { err: 0.18, taps: 3, rough: 20.67, fin: 19.87, bias: undefined }),
    donePiece(2, { err: 0.04, taps: 1, rough: 20.63, fin: 20.01, bias: -0.065 }),
    donePiece(3, { err: 0.03, taps: 0, rough: 20.61, fin: 19.99, bias: -0.065 }),
    piece4,
    ...[5, 6, 7, 8, 9].map(queued),
  ],
  opDurations: { op10: 70_000, op20: 14 * MIN, op30: 52_000, op40: 21 * MIN + 40_000, op50: 90_000, op60: 6000, op70: 15 * MIN + 30_000, op80: 80_000 },
};

const ref = { runId: demoRun.id, piece: 4, opId: "op10" };

export const demoRequests: Record<string, HumanRequest> = {
  align: { kind: "align", ...ref, round: 3, magnitude: 0.07, angleDeg: 61, instruction: "Tap the 61° side by about 0.05 mm", trend: [0.31, 0.12, 0.07] },
  start_op: { kind: "start_op", ...ref, opId: "op20", title: "Setup 1 · dish + hole", blockedBy: [], warnings: [] },
  blocked: { kind: "start_op", ...ref, opId: "op40", title: "Setup 2 · rough", blockedBy: ["Machine is Run, not Idle"], warnings: ["Needs T2; the active tool is T1."] },
  checklist: { kind: "checklist", ...ref, items: ["Chips cleared from chuck jaws", "Bar seated against stop", "Chuck tightened"] },
  measure: { kind: "measure", ...ref, opId: "op50", features: ops.flatMap((o) => (o.kind === "measure" ? o.features.slice(0, 1) : [])).slice(0, 1) },
  approve_adjust: {
    kind: "approve_adjust", ...ref, opId: "op60",
    diff: [{ target: "finish allowance", before: 0.3, after: 0.235 }, { target: "G55.Z", before: -58.214, after: -58.214 }],
  },
  check: { kind: "check", ...ref, opId: "op30", question: "Is the probe cable plugged in and the 3D probe seated?" },
  gate_failed: { kind: "gate_failed", ...ref, opId: "op80", failures: ["Stem Ø 19.87 outside 20.00 ± 0.02 (−0.13)"] },
};

const brief = `# Menorah insert

Aluminium insert for the menorah base. **Stem Ø20.00 is a press fit; never over.**

- Dish face is the datum for setup 2.
- Bars are 6061 Ø32 nominal, measured per piece.
- Setup 1 chucks the bar; setup 2 is on the rotary.
`;

export const demoPart: PartDetail = {
  id: "part_menorah", slug: "menorah-insert", name: "menorah-insert", origin: { kind: "git", url: "git@github.com:will/menorah-insert.git", branch: "main" },
  head: "9be41a07c3d5e8f2a1b0", behind: 2, ahead: 1, updatedAt: Date.now(),
  manifest: { name: "menorah-insert", slug: "menorah-insert", material: "6061 aluminium Ø32", brief: undefined, decisions: undefined, process: undefined, gcode: undefined, model: undefined },
  briefMarkdown: brief,
  decisionsMarkdown: "- Stem Ø20.00: press fit into the base; leave 0.30 finish allowance per side.\n- Two setups so the dish face can be the datum.",
  files: [
    { path: "gcode/menorah-setup1-dish-hole.nc", size: 412_000, kind: "gcode", md5: MD5[0] },
    { path: "gcode/menorah-setup2-probe.nc", size: 1_240_000, kind: "gcode", md5: MD5[1] },
    { path: "gcode/menorah-setup2-v3.nc", size: 980_000, kind: "gcode", md5: MD5[2] },
    { path: "cad/insert.py", size: 3200, kind: "cad", md5: undefined },
  ],
  facts: [
    { id: "f1", ts: Date.now() - 3 * 60 * MIN, text: "T2 finishes 0.13 under; apply a −0.065/side bias.", tags: ["tool:T2"], source: "run" },
    { id: "f2", ts: Date.now() - 2 * 60 * MIN, text: "Bars come out tilted 0.6–0.75° after setup 1 into the fixture.", tags: ["fixture:rotary"], source: "copilot" },
  ],
  processes: [{ id: demoProcess.id, name: demoProcess.name, version: demoProcess.version, ops: ops.length }],
};

/** Load the demo into projectStore. `req` picks which human request is showing (see demoRequests). */
export function loadDemoRun(req?: string): void {
  const kind = req ?? new URLSearchParams(location.search).get("req") ?? "align";
  const request = demoRequests[kind] ?? demoRequests.align;
  const m = handleProjectMessage;
  m({ type: "parts", parts: [{ id: demoPart.id, slug: demoPart.slug, name: demoPart.name, origin: demoPart.origin, head: demoPart.head, behind: 2, ahead: 1, updatedAt: Date.now() }, { id: "p2", slug: "bracket", name: "bracket-v2", origin: { kind: "local" }, head: undefined, behind: 0, ahead: 0, updatedAt: Date.now() - 86_400_000 }] });
  m({ type: "openPart", partId: demoPart.id });
  m({ type: "part", part: demoPart });
  m({ type: "partUpdates", updates: { partId: demoPart.id, commits: [{ sha: "c0ffee12345", subject: "Reduce stem finish allowance to 0.25", author: "will", ts: Date.now() - 3600_000 }, { sha: "b17e3a99021", subject: "Re-post setup 2 finish", author: "will", ts: Date.now() - 7200_000 }], changedFiles: [{ path: "gcode/menorah-setup2-v3.nc", change: "modified" }, { path: "PART.md", change: "modified" }], affectsOps: [{ runId: demoRun.id, opId: "op70", path: "gcode/menorah-setup2-v3.nc" }] } });
  m({ type: "process", process: demoProcess });
  m({ type: "run", run: demoRun });
  if (request) m({ type: "humanRequests", requests: [request] });
  m({ type: "aiLock", lock: { holder: { kind: "mcp", tokenId: "t1", name: "design-agent" }, since: Date.now(), idleTimeoutMs: 600_000 } });
  useProjectStore.setState({ selected: { runId: demoRun.id, piece: 2 } });
}
