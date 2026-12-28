import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { parseStatus, type LevelingState, type LibraryFile } from "@spindlemate/protocol";
import { fileToolpath, LevelingService } from "../src/leveling.js";

const FILE = ["G21 G90", "G55", "M6 T1", "M3 S12000", "G0 X0 Y0 Z5", "G1 Z-0.2 F300", "G1 X40 Y0 F800", "G3 X40 Y30 I0 J15", "G1 X0 Y30", "G0 Z20", "G0 X100 Y100", "M30"].join("\n");
const NO_M6 = ["G21 G90", "M3 S12000", "G0 X0 Y0 Z5", "G1 Z-0.2 F300", "G1 X10 Y10 F800", "M30"].join("\n");

function rig(files: Record<string, string> = { "plate.nc": FILE }, config: Record<string, string> = {}) {
  const driver = new EventEmitter() as EventEmitter & { lastStatus: undefined; sent: string[]; uploads: string[]; command(l: string): Promise<string[]>; upload(p: string): Promise<{ skipped: boolean }> };
  driver.lastStatus = undefined;
  driver.sent = [];
  driver.uploads = [];
  driver.command = async (l: string) => {
    driver.sent.push(l);
    const m = /^config-get sd (\S+)$/.exec(l);
    if (m) return config[m[1]!] !== undefined ? [`sd: ${m[1]} is set to ${config[m[1]!]}`] : [`sd: ${m[1]} is not in config`];
    return [];
  };
  driver.upload = async (p: string) => {
    driver.uploads.push(p);
    return { skipped: false };
  };
  const state = new Map<string, unknown>();
  const logs: string[] = [];
  const lib: LibraryFile[] = Object.keys(files).map((name, i) => ({ id: `f${i}`, name, size: files[name]!.length, md5: "x", addedAt: i, stats: undefined }));
  const svc = new LevelingService({
    driver: driver as never,
    store: { getState: <T>(k: string) => state.get(k) as T | undefined, setState: (k, v) => void state.set(k, v), log: (_s, t) => void logs.push(t) },
    library: { list: () => lib, get: (id) => lib.find((f) => f.id === id), bytes: (id) => new TextEncoder().encode(files[lib.find((f) => f.id === id)!.name]!) },
    jobActive: () => false,
    now: () => 1000,
  });
  svc.start();
  const changes: LevelingState[] = [];
  svc.on("change", (s) => changes.push(s));
  return { driver, svc, logs, changes, state };
}

describe("fileToolpath", () => {
  it("cutting extent (arcs included, rapids not), WCS and tool change before the cut", () => {
    const p = fileToolpath(FILE);
    expect(p.cut).toEqual({ minX: 0, minY: 0, maxX: expect.closeTo(55, 3), maxY: 30 });
    expect(p.wcs).toBe("G55");
    expect(p.toolChangeFirst).toBe(true);
    expect(p.firstTool).toBe(1);
    expect(fileToolpath(NO_M6).toolChangeFirst).toBe(false);
  });
});

describe("LevelingService.prepare", () => {
  it("a file: WCS, buffered M495 over its extent, play; uploads it", async () => {
    const { svc, driver } = rig({ "plate.nc": FILE }, { "leveling-strategy.rectangular-grid.size": "7" });
    const r = await svc.prepare({ file: "/sd/gcodes/plate.nc", inset: 1 });
    expect(r.lines).toEqual(["G55", "buffer M495 X1 Y1 A53 B28 I5 J5 H5 P1", "play /sd/gcodes/plate.nc"]);
    expect(r.file).toMatchObject({ name: "plate.nc", uploaded: true });
    expect(driver.uploads).toEqual(["/sd/gcodes/plate.nc"]);
    expect(r.notes.join(" ")).toMatch(/Z zero must be set at that corner/);
  });

  it("level now over an area, with Z zero", async () => {
    const { svc, driver } = rig();
    const r = await svc.prepare({ area: { x: 0, y: 0, width: 20, depth: 10 }, xPoints: 3, yPoints: 2, height: 3, zeroZ: true });
    expect(r.lines).toEqual(["M495 X0 Y0 O0 F0 A20 B10 I3 J2 H3 P1"]);
    expect(driver.uploads).toEqual([]);
  });

  it("refuses a file that cuts before any M6 (the probe would stay in)", async () => {
    const { svc } = rig({ "flat.nc": NO_M6 });
    await expect(svc.prepare({ file: "flat.nc" })).rejects.toThrow(/probe in the spindle/);
    await expect(svc.prepare({ file: "flat.nc", play: false })).resolves.toMatchObject({ lines: [expect.stringMatching(/^M495 /)] });
  });

  it("refuses a grid bigger than the machine's", async () => {
    const { svc } = rig({ "plate.nc": FILE }, { "leveling-strategy.rectangular-grid.size": "5" });
    await expect(svc.prepare({ file: "plate.nc", xPoints: 6, yPoints: 5 })).rejects.toThrow(/30 points is more than the machine's grid holds \(25\)/);
  });

  it("refuses when leveling is off in config, and unknown files without an area", async () => {
    await expect(rig({ "plate.nc": FILE }, { "leveling-strategy.rectangular-grid.enable": "false" }).svc.prepare({ file: "plate.nc" })).rejects.toThrow(/off in the machine's config/);
    await expect(rig().svc.prepare({ file: "other.nc" })).rejects.toThrow(/isn't in the library/);
  });
});

describe("LevelingService watching the machine", () => {
  it("records the grid from the firmware's replies, with the file it was for", async () => {
    const { svc, driver, logs, state } = rig();
    const r = await svc.prepare({ file: "plate.nc" });
    for (const l of r.lines) driver.emit("sent", l, "copilot");
    for (const l of [
      "Auto leveling, grid: 2 * 2 height: 5.00",
      "Probe start ht: 5.000 mm, start MCS x,y: -100.000,-80.000, rectangular bed width,height in mm: 55.000,30.000, grid size: 2x2",
      "DEBUG: X-100.000, Y-80.000, Z0.000",
      "DEBUG: X-45.000, Y-80.000, Z0.040",
      "DEBUG: X-45.000, Y-50.000, Z-0.060",
      "DEBUG: X-100.000, Y-50.000, Z0.020",
      "Max deviation from zero: 0.060",
      "Max deviation between highest and lowest: 0.100",
      "Probe completed.",
    ])
      driver.emit("text", l);
    const g = svc.state.grid!;
    expect(g.status).toBe("done");
    expect(g.file).toBe("/sd/gcodes/plate.nc");
    expect(g.wcs).toBe("G55");
    expect(g.area).toEqual(r.area);
    expect(g.samples).toHaveLength(4);
    expect(g.range).toBe(0.1);
    expect(logs).toContain("leveling.done");
    expect(state.get("leveling.grid")).toEqual(g);
  });

  it("compensation on/off from the status O: field", () => {
    const { svc, driver, logs } = rig();
    driver.emit("status", parseStatus("<Idle|MPos:0,0,0|WPos:0,0,0|O:0.100>"));
    expect(svc.state).toMatchObject({ active: true, maxDelta: 0.1 });
    driver.emit("status", parseStatus("<Idle|MPos:0,0,0|WPos:0,0,0>"));
    expect(svc.state.active).toBe(false);
    expect(logs).toEqual(["leveling.on", "leveling.off"]);
  });

  it("a failed probe ends the grid as failed", () => {
    const { svc, driver } = rig();
    driver.emit("text", "Auto leveling, grid: 5 * 5 height: 5.00");
    driver.emit("text", "Probe failed to complete, check the initial probe height and/or initial_height settings");
    expect(svc.state.grid).toMatchObject({ status: "failed", message: expect.stringMatching(/^Probe failed/) });
  });
});
