import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseStatus, type CuttingTool, type FileEntry, type LibraryFile, type MachineStatus } from "@spindlemate/protocol";
import { analyzeGcode } from "../src/analyze.js";
import { entryWarnings, JobFiles, sdName } from "../src/jobFiles.js";
import { copilotJobFileTools } from "../src/jobFilesPlugin.js";
import { Library } from "../src/library.js";
import { Store } from "../src/store.js";

const PLATE = ["(T1 D=3.175 CR=0 - ZMIN=-0.2 - flat end mill)", "G21 G90", "G55", "M6 T1", "M3 S12000", "G0 X0 Y0 Z5", "G1 Z-0.2 F300", "G1 X40 Y0 F800", "G0 Z20", "M30"].join("\n");
const NO_M6 = ["G21 G90", "M3 S12000", "G0 X0 Y0 Z5", "G1 Z-0.2 F300", "G1 X10 Y10 F800", "M30"].join("\n");

function rig(opts: { status?: string; homed?: boolean; busy?: string; onCard?: FileEntry[]; skipped?: boolean; inventory?: CuttingTool[] } = {}) {
  const store = new Store(":memory:");
  const library = new Library(store.db, mkdtempSync(join(tmpdir(), "mc-jf-")), analyzeGcode);
  const uploads: string[] = [];
  const driver = {
    lastStatus: parseStatus(opts.status ?? "<Idle|MPos:0,0,0,0|WPos:0,0,0,0|F:0,0,100|S:0,0,100|T:1,0>") as MachineStatus | undefined,
    homed: opts.homed ?? true,
    upload: async (p: string) => {
      uploads.push(p);
      return { skipped: opts.skipped ?? false };
    },
  };
  const svc = new JobFiles({ driver, library, busy: () => opts.busy, listSd: async () => opts.onCard ?? [], inventory: () => opts.inventory ?? [] });
  const loaded: LibraryFile[] = [];
  let libraryEvents = 0;
  svc.on("load", (f) => loaded.push(f));
  svc.on("library", () => libraryEvents++);
  return { svc, library, uploads, loaded, libraryEvents: () => libraryEvents };
}

describe("JobFiles", () => {
  it("save_gcode adds to the library once per name and content", async () => {
    const r = rig();
    const tools = copilotJobFileTools(r.svc);
    const save = tools.find((t) => t.name === "save_gcode")!;
    const a = await save.call({ name: "plate.nc", content: PLATE }, { conversationId: "c" });
    expect(a).toMatchObject({ ok: true, result: { name: "plate.nc", existed: false, stats: { tools: [1] } } });
    const b = await save.call({ name: "plate.nc", content: PLATE }, { conversationId: "c" });
    expect(b).toMatchObject({ ok: true, result: { existed: true } });
    expect(r.library.list()).toHaveLength(1);
    expect(r.libraryEvents()).toBe(1);
  });

  it("sd_upload: SD name without spaces, says when it replaced a different file, refuses while busy", async () => {
    const r = rig({ onCard: [{ name: "my_plate.nc", isDir: false, size: 3, modified: "" }] });
    r.library.add("my plate.nc", new TextEncoder().encode(PLATE));
    const up = await r.svc.upload("my plate.nc");
    expect(up).toMatchObject({ sdPath: "/sd/gcodes/my_plate.nc", sent: true, replaced: true });
    expect(r.uploads).toEqual(["/sd/gcodes/my_plate.nc"]);
    const same = rig({ skipped: true });
    same.library.add("p.nc", new TextEncoder().encode(PLATE));
    expect(await same.svc.upload("/sd/gcodes/p.nc")).toMatchObject({ sent: false, replaced: false });
    const busy = rig({ busy: "A job is running" });
    busy.library.add("p.nc", new TextEncoder().encode(PLATE));
    await expect(busy.svc.upload("p.nc")).rejects.toThrow(/A job is running: the SD card can't be written now/);
    expect(sdName("a b?c.nc")).toBe("a_b_c.nc");
  });

  it("load_job shows the file in the job strip; unknown files are refused", () => {
    const r = rig();
    const f = r.library.add("p.nc", new TextEncoder().encode(PLATE));
    r.svc.load(f.id);
    expect(r.loaded.map((x) => x.id)).toEqual([f.id]);
    expect(() => r.svc.load("nope.nc")).toThrow(/No library file "nope.nc"/);
  });

  it("run_prepare uploads, loads, returns the play line and the checks", async () => {
    const r = rig({ homed: false, inventory: [] });
    r.library.add("plate.nc", new TextEncoder().encode(PLATE));
    const p = await r.svc.prepareRun("plate.nc", "G55");
    expect(p.lines).toEqual(["G55", "play /sd/gcodes/plate.nc"]);
    expect(r.uploads).toEqual(["/sd/gcodes/plate.nc"]);
    expect(r.loaded).toHaveLength(1);
    const notes = p.notes.join(" ");
    expect(notes).toMatch(/not be homed/);
    expect(notes).toMatch(/T1 Ø3.175/);
    expect(notes).not.toMatch(/before any tool change/);

    const b = rig();
    b.library.add("nom6.nc", new TextEncoder().encode(NO_M6));
    const q = await b.svc.prepareRun("nom6.nc");
    expect(q.lines).toEqual(["play /sd/gcodes/nom6.nc"]);
    expect(q.notes.join(" ")).toMatch(/cuts before any tool change \(M6\), so it cuts with the tool in the spindle now \(T1\)/);
    expect(q.notes.join(" ")).toMatch(/selects no work offset/);
  });

  it("run_prepare flags a file that lowers Z onto the tool setter after M6; entryWarnings maps it by SD path", async () => {
    const r = rig();
    const f = r.library.add("mask board.nc", new TextEncoder().encode(["G90", "T2 M6", "G0 Z5.000", "G0 X1 Y1", "G1 Z-0.1 F100", "G1 X5 F300"].join("\n")));
    const p = await r.svc.prepareRun(f.id);
    expect(p.notes[0]).toMatch(/^UNSAFE START: Line 3 \(G0 Z5.000\) lowers Z right after a tool change/);
    const w = entryWarnings(r.library.list());
    expect(Object.keys(w).sort()).toEqual(["/sd/gcodes/mask board.nc", "/sd/gcodes/mask_board.nc"]);
    r.library.add("mask board.nc", new TextEncoder().encode(PLATE.replace("G0 X0 Y0 Z5", "G0 X0 Y0 Z5")));
    expect(entryWarnings(r.library.list())).toEqual({});
  });

  it("run_prepare refuses when the machine isn't Idle", async () => {
    const r = rig({ status: "<Run|MPos:0,0,0,0|WPos:0,0,0,0|F:0,0,100|S:0,0,100|T:1,0>" });
    r.library.add("plate.nc", new TextEncoder().encode(PLATE));
    await expect(r.svc.prepareRun("plate.nc")).rejects.toThrow(/The machine is Run/);
    expect(r.uploads).toEqual([]);
  });
});
