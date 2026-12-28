import { afterEach, describe, expect, it } from "vitest";
import type { HumanRequest } from "@spindlemate/protocol";
import { parseProcessYaml, processToYaml } from "../src/projects/process.js";
import { saveProcessChecked } from "../src/projects/processSave.js";
import { rig, type Rig } from "./support/scripted.js";
import { FakeJobs, projectsRig, type ProjectsRig } from "./support/projects.js";

/**
 * A step that has Will set the setup's work origin (setsOrigin): the Now bar request says which
 * origin and which axes are set, a cut warns when that origin wasn't set on this piece, and a save
 * refuses a cut file that selects another origin than its setup's.
 */

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c();
});

const PROCESS = `
name: Board
setups:
  - { id: bottom, name: Board bottom, wcs: G54 }
ops:
  - { id: op10, title: Mount and zero, kind: manual, setup: bottom, setsOrigin: [x, y, z], checklist: [Tape the blank down, Set the corner and Z] }
  - { id: op20, title: Isolation, kind: cut, setup: bottom, file: gcode/iso.nc }
`;

interface T extends Rig, ProjectsRig {
  partId: string;
  processId: string;
}

async function setup(files: Record<string, string> = {}): Promise<T> {
  const r = rig({});
  cleanups.push(r.cleanup);
  const jobs = new FakeJobs(r.library);
  const machine = {
    get connection() {
      return r.driver.connection;
    },
    get lastStatus() {
      return r.driver.lastStatus;
    },
    homed: true as boolean | undefined,
  };
  const pr = projectsRig({ store: r.store, plans: r.plans, jobs, library: r.library, machine });
  cleanups.push(pr.cleanup);
  const part = await pr.projects.parts.create("board");
  await pr.projects.parts.commitFiles(part.id, { "process.yaml": PROCESS, "gcode/iso.nc": "G54\nG0 X1 Y1\nG1 Z-0.1 F100\nM2\n", ...files }, "test process");
  const processId = `${part.id}:main`;
  if (!pr.projects.processes.latest(processId)) throw new Error(`process not registered: ${pr.projects.parts.processError(part.id)}`);
  return { ...r, ...pr, partId: part.id, processId };
}

const set = (t: T, targets: string[], line = "G10 L20 P0", ts?: number) => {
  const payload = { diffs: targets.map((target) => ({ target, before: -10, after: -20 })), cause: { kind: "command", line, source: "ui" } };
  if (ts === undefined) t.store.log("server", "offset.change", payload);
  else t.store.db.prepare("INSERT INTO events (ts, source, type, payload) VALUES (?, 'server', 'offset.change', ?)").run(ts, JSON.stringify(payload));
};

describe("work origin steps", () => {
  it("setsOrigin round-trips through process.yaml, and needs a setup", () => {
    const p = parseProcessYaml(PROCESS, "board");
    expect(p.ops[0]!.setsOrigin).toEqual(["x", "y", "z"]);
    expect(processToYaml(p)).toMatch(/setsOrigin:\n\s+- x\n\s+- y\n\s+- z/);
    expect(() => parseProcessYaml(PROCESS.replace("setup: bottom, setsOrigin", "setsOrigin"), "board")).toThrow(/sets a work origin, but it has no setup/);
  });

  it("the checklist names the setup's origin and shows the axes set during the step; the cut warns until all are set", async () => {
    const t = await setup();
    set(t, ["G54.Z"], "G10 L20 P0 Z0", Date.now() - 86_400_000); // yesterday's board
    const run = t.projects.runs.createRun({ processId: t.processId, quantity: 1, order: "piece_major", name: undefined });
    await t.projects.runs.startRun(run.id);
    const req = (): HumanRequest | undefined => t.projects.runs.requests().find((r) => r.runId === run.id);
    expect(req()).toMatchObject({ kind: "checklist", origin: { wcs: "G54", setupName: "Board bottom", axes: ["x", "y", "z"], set: [] } });

    // X was already zero there, so only Y changed; the command named both, so both count
    set(t, ["G54.Y"], "G10 L20 P0 X0 Y0");
    t.projects.runs.refresh();
    expect(req()).toMatchObject({ kind: "checklist", origin: { set: ["x", "y"] } });

    await t.projects.runs.checklistDone(run.id, 1, "op10");
    const before = await t.projects.runs.checkOp(run.id, 1, "op20");
    const warn = before.warnings.find((w) => /hasn't been set on this piece/.test(w));
    expect(warn).toMatch(/^Work origin 1 \(G54\), the zero for Board bottom, hasn't been set on this piece: Z last set .+\. Set it before cutting, or this cut runs on that old zero\.$/);

    set(t, ["G54.Z"], "G10 L20 P0 Z0");
    const after = await t.projects.runs.checkOp(run.id, 1, "op20");
    expect(after.warnings.join(" ")).not.toMatch(/hasn't been set on this piece/);
  });

  it("no zeroing step in the setup (a fixed fixture): no origin warning", async () => {
    const t = await setup({ "process.yaml": PROCESS.replace(", setsOrigin: [x, y, z]", "") });
    const run = t.projects.runs.createRun({ processId: t.processId, quantity: 1, order: "piece_major", name: undefined });
    await t.projects.runs.startRun(run.id);
    await t.projects.runs.checklistDone(run.id, 1, "op10");
    expect((await t.projects.runs.checkOp(run.id, 1, "op20")).warnings.join(" ")).not.toMatch(/hasn't been set/);
  });

  it("saving refuses a cut file that selects another work origin than its setup's", async () => {
    const t = await setup({ "gcode/iso.nc": "G56\nG0 X1 Y1\nM2\n" });
    const proc = t.projects.processes.latest(t.processId)!;
    await expect(saveProcessChecked(t.projects, { ...proc, name: "Board v2" }, "ui")).rejects.toThrow(/"gcode\/iso\.nc" cuts in G56, but its setup \(Board bottom\) zeroes G54\. Change the setup's work origin to G56, or change the file to select G54\./);
    // in a comment it doesn't count
    await t.projects.parts.commitFiles(t.partId, { "gcode/iso.nc": "(was G56)\nG54\nG0 X1 Y1\nM2\n" }, "fix");
    await expect(saveProcessChecked(t.projects, { ...proc, name: "Board v3" }, "ui")).resolves.toMatchObject({ name: "Board v3" });
  });
});
