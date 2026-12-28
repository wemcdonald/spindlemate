/**
 * The M4 story as synthetic journal rows (what app.ts, plans.ts, jobs and machineState log):
 * home, jogs, a corner probe plan, op1, park, a gap, a Z probe plan, op2, `$#`, a hand-typed
 * `G10 L20 P0 Z-0.15`, op2 again, then op1 again (piece 2).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { LibraryFile, OffsetDiff } from "@spindlemate/protocol";
import type { Library } from "../../src/library.js";
import type { EventRow } from "../../src/store.js";

export const FIXTURES = new URL(".", import.meta.url).pathname;

/** Local time on 2026-12-01. */
export const at = (h: number, m: number, s = 0) => new Date(2026, 11, 1, h, m, s).getTime();

export function addM4Files(library: Library): { op1: LibraryFile; op2: LibraryFile } {
  const read = (f: string) => new Uint8Array(readFileSync(join(FIXTURES, "repo-bracket", f)));
  return { op1: library.add("bracket-op1-face-profile.nc", read("bracket-op1-profile.nc")), op2: library.add("bracket-op2-flip-face.nc", read("bracket-op2-face.nc")) };
}

export class Journal {
  rows: EventRow[] = [];
  private id = 0;
  add(ts: number, source: string, type: string, payload: unknown): this {
    this.rows.push({ id: ++this.id, ts, source, type, payload });
    return this;
  }
  cmd(ts: number, line: string, source = "ui"): this {
    return this.add(ts, source, "command", { line });
  }
  plan(id: string, title: string, start: number, steps: string[][], diffs: OffsetDiff[]): this {
    this.add(start - 2000, "ui", "plan.submitted", { id, title, status: "proposed", message: undefined, steps: steps.map((g) => ({ d: g.join(" "), g, v: "auto" })) });
    this.add(start - 1000, "ui", "plan.approved", { id });
    let t = start;
    steps.forEach((g, i) => {
      this.add(t, "ui", "plan.step.start", { id, step: i, gcode: g, verdict: "auto" });
      for (const line of g) this.cmd(t + 100, line);
      if (g.some((l) => /G38/.test(l))) this.cmd(t + 200, "M400");
      this.add(t + 3000, "ui", "plan.step.done", { id, step: i, output: [], captured: undefined });
      t += 4000;
    });
    this.add(t, "ui", "plan.done", { id, message: undefined, results: {} });
    if (diffs.length) this.add(t + 500, "server", "offset.change", { id: `oc-${id}`, ts: t + 500, diffs, cause: { kind: "plan", planId: id, step: steps.length - 1 }, undoable: true });
    return this;
  }
  play(ts: number, f: LibraryFile, minutes: number, toolChanges: { at: number; tool: number }[] = []): this {
    const path = `/sd/gcodes/${f.name}`;
    this.cmd(ts - 2000, `upload ${path} (${f.size} bytes)`);
    this.add(ts, "server", "file.play", { path, libraryId: f.id, name: f.name, md5: f.md5, partRun: false });
    this.cmd(ts, `play ${path}`);
    for (const t of toolChanges) this.add(t.at, "server", "notify", { level: "warning", title: "Tool change needed", body: `Tool ${t.tool}` });
    this.add(ts + minutes * 60_000, "server", "notify", { level: "success", title: "Job finished", body: path });
    return this;
  }
}

export function m4Journal(files: { op1: LibraryFile; op2: LibraryFile }): Journal {
  const j = new Journal();
  j.cmd(at(9, 58), "$H");
  j.add(at(9, 58, 20), "machine", "homed", { homed: true, restored: false });
  for (let i = 0; i < 12; i++) j.cmd(at(10, 1) + i * 10_000, `$J ${i % 2 ? "Y" : "X"}-10 F1000`);
  j.plan(
    "plan-corner",
    "Corner probe, front-left + top",
    at(10, 5),
    [
      ["M498"],
      ["G90 G53 G0 Z-1"],
      ["G90 G53 G0 X-165 Y-115"],
      ["G90 G53 G0 Z-8"],
      ["G38.2 Z-10 F150"],
      ["G54"],
      ["G10 L20 P0 Z0"],
      ["G91 G0 Z3", "G0 X-8", "G0 Z-6", "G90"],
      ["G38.2 X10 F150"],
      ["G10 L20 P0 X1"],
      ["G91 G0 X-2 Z6", "G0 X10 Y-8", "G0 Z-6", "G90"],
      ["G38.2 Y10 F150"],
      ["G10 L20 P0 Y1"],
      ["G90 G53 G0 Z-1"],
    ],
    [
      { target: "G54.X", before: -150, after: -160.4 },
      { target: "G54.Y", before: -100, after: -110.62 },
      { target: "G54.Z", before: -10, after: -12.75 },
    ],
  );
  j.play(at(10, 12), files.op1, 24, [{ at: at(10, 27), tool: 3 }]);
  j.cmd(at(10, 37), "G53 G0 Z-3");
  j.plan(
    "plan-ztop",
    "Z probe, top",
    at(10, 46),
    [["M498"], ["G90 G53 G0 Z-1"], ["G38.2 Z-20 F100"], ["G54"], ["G10 L20 P0 Z0"], ["$#"], ["G91 G0 Z2", "G90"], ["G90 G53 G0 Z-1"]],
    [{ target: "G54.Z", before: -12.75, after: -16.8 }],
  );
  j.play(at(10, 48), files.op2, 9);
  j.cmd(at(10, 57, 30), "$#");
  j.cmd(at(10, 58), "G10 L20 P0 Z-0.15");
  j.add(at(10, 58, 5), "server", "offset.change", { id: "oc-typed", ts: at(10, 58, 5), diffs: [{ target: "G54.Z", before: -16.8, after: -16.95 }], cause: { kind: "command", line: "G10 L20 P0 Z-0.15", source: "ui" }, undoable: true });
  j.play(at(11, 0), files.op2, 3);
  j.play(at(11, 5), files.op1, 24, [{ at: at(11, 20), tool: 3 }]);
  return j;
}
