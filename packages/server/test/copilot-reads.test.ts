/**
 * Reads never wait for approval: a plan made only of reads runs at once, and the copilot (and MCP)
 * read the machine, its SD card and the Part's files with direct tools instead of plans. Real
 * driver + plans + safety classifier against fake-z1.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FakeZ1 } from "makera-z1/sim";
import { DEFAULT_SAFETY_CONFIG, escapePath, parseFileList, parseProbeLine } from "@spindlemate/protocol";
import { DEFAULT_DRIVER_OPTIONS, MachineDriver } from "../src/driver.js";
import { Library } from "../src/library.js";
import { Store } from "../src/store.js";
import { tcpTransport } from "makera-z1/node";
import { PlanService } from "../src/plans.js";
import { safetyClassifier } from "../src/classifier.js";
import { liveSnapshot } from "../src/snapshot.js";
import { MachineStateService } from "../src/machineState.js";
import { readTools, type ToolDeps, type ToolOutcome } from "../src/copilot/tools.js";
import { copilotProjectTools, ProjectViews } from "../src/projects/tools.js";
import { createDemoPart } from "../src/projects/demo.js";
import { FakeJobs, projectsRig } from "./support/projects.js";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function until(fn: () => boolean, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error(`timeout: ${fn.toString().slice(0, 120)}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function setup() {
  const fake = new FakeZ1({ tcpPort: 0, speedMmPerSec: 30 });
  const { tcpPort } = await fake.start();
  cleanups.push(() => fake.stop());
  const driver = new MachineDriver({ ...DEFAULT_DRIVER_OPTIONS, host: "127.0.0.1", port: tcpPort, transport: tcpTransport, readOnly: false, discoveryPort: undefined });
  cleanups.push(() => driver.stop());
  const store = new Store(":memory:");
  cleanups.push(() => store.close());
  const library = new Library(store.db, mkdtempSync(join(tmpdir(), "mc-lib-")), () => undefined);
  const plans: PlanService = new PlanService({
    driver,
    store,
    classifier: safetyClassifier,
    safety: () => DEFAULT_SAFETY_CONFIG,
    approvalMode: () => "plan_with_checkpoints",
    snapshot: () => liveSnapshot(driver, state),
    parseProbe: parseProbeLine,
    idleTimeoutMs: 5000,
  });
  const state: MachineStateService = new MachineStateService({ driver, store, plans });
  cleanups.push(() => state.stop());
  state.start();
  driver.start();
  await until(() => driver.connection === "connected" && driver.lastStatus !== undefined);
  const deps: ToolDeps = {
    machine: driver,
    store,
    library,
    plans,
    listSdFiles: async (dir) => parseFileList((await driver.command(`ls -s ${escapePath(dir)}`, "server")).join("\n")),
    readCommand: (line) => driver.command(line, "server"),
  };
  const tool = async (name: string, input: unknown): Promise<ToolOutcome> => {
    const t = readTools.find((x) => x.name === name);
    if (!t) throw new Error(`no tool ${name}`);
    return t.call(deps, input);
  };
  return { fake, driver, store, library, plans, deps, tool };
}

describe("reads need no approval", () => {
  it("a plan made only of reads runs at once; one that moves still waits", async () => {
    const { plans, store, driver } = await setup();
    await driver.home("ui");
    await until(() => driver.homed === true && driver.lastStatus?.state === "Idle");
    const reads = await plans.submit(
      { title: "probe input check", summary: "", steps: [{ description: "Sensor report", gcode: ["diagnose"] }, { description: "Offsets", gcode: ["$#", "$G"] }, { description: "The file", gcode: ["cat /sd/gcodes/TopClamp.nc 5"] }] },
      "copilot",
    );
    await until(() => reads.status === "done");
    expect(store.recent().some((e) => e.type === "plan.approved" && e.source === "ui")).toBe(false);
    const move = await plans.submit({ title: "park", summary: "", steps: [{ description: "Raise Z", gcode: ["G53 G0 Z-1"] }] }, "copilot");
    await new Promise((r) => setTimeout(r, 200));
    expect(move.status).toBe("proposed");
  });
});

describe("copilot read tools", () => {
  it("read_machine runs read-only commands and refuses anything else", async () => {
    const { tool, fake } = await setup();
    const r = await tool("read_machine", { command: "$#" });
    expect(r.ok && JSON.stringify(r.result)).toMatch(/\[G54:/);
    const bad = await tool("read_machine", { command: "G0 X0" });
    expect(bad).toMatchObject({ ok: false, error: expect.stringMatching(/not on the read-only list.*propose a plan/) });
    expect(fake.received).not.toContain("G0 X0");
  });

  it("read_sd_file reads a file on the SD card, and lists the folder when the name is wrong", async () => {
    const { tool, driver, fake } = await setup();
    await driver.upload("/sd/gcodes/menorah-setup2-probe-v2.nc", new TextEncoder().encode("G21 G90\nG38.2 Z-10 F100\nG10 L20 P0 Z0\nM30\n"));
    const r = await tool("read_sd_file", { path: "/sd/gcodes/menorah-setup2-probe-v2.nc", lines: 2 });
    expect(r).toMatchObject({ ok: true, result: { found: true, lines: ["1: G21 G90", "2: G38.2 Z-10 F100"], truncated: true } });
    const all = await tool("read_sd_file", { path: "menorah-setup2-probe-v2.nc" });
    expect(all).toMatchObject({ ok: true, result: { path: "/sd/gcodes/menorah-setup2-probe-v2.nc", found: true, truncated: false } });
    const miss = await tool("read_sd_file", { path: "/sd/gcodes/menorah-probe.nc" });
    expect(miss).toMatchObject({ ok: true, result: { found: false, firmware: "File not found: /sd/gcodes/menorah-probe.nc" } });
    expect(miss.ok && (miss.result as { filesInDir: string[] }).filesInDir).toContain("menorah-setup2-probe-v2.nc");
    // a listed file the firmware's cat can't open (the Z1 on fw 1.0.12): point at the Part copy
    fake.failCat = true;
    const listedMiss = await tool("read_sd_file", { path: "/sd/gcodes/menorah-setup2-probe-v2.nc" });
    expect(listedMiss).toMatchObject({ ok: true, result: { found: false, note: expect.stringMatching(/read_part_file/) } });
  });

  it("read_part_file reads the open Part's files (text with md5; binaries by size; nothing outside the Part)", async () => {
    const { store, library, plans, driver } = await setup();
    const pr = projectsRig({ store, plans, jobs: new FakeJobs(library), library, machine: { connection: "connected", lastStatus: driver.lastStatus, homed: true } });
    cleanups.push(pr.cleanup);
    const demo = await createDemoPart(pr.projects.parts);
    const t = copilotProjectTools(pr.projects, new ProjectViews(pr.projects, async (w) => pr.wcs[w])).find((x) => x.name === "read_part_file")!;
    const yaml = await t.call({ partId: demo.id, path: "process.yaml", limit: 3000 }, { conversationId: "c1" });
    if (!yaml.ok) throw new Error(yaml.error);
    const res = (yaml as { ok: true; result: { lines: string[]; md5: string; totalLines: number } }).result;
    expect(res.lines.join("\n")).toMatch(/id: op10/);
    expect(res.md5).toMatch(/^[0-9a-f]{32}$/);
    // the open Part is the default
    pr.projects.agents.open(demo.id);
    const def = await t.call({ path: "process.yaml", limit: 1 }, { conversationId: "c2" });
    expect(def).toMatchObject({ ok: true, result: { partId: demo.id, offset: 0, truncated: true } });
    const out = await t.call({ partId: demo.id, path: "../../etc/passwd" }, { conversationId: "c1" });
    expect(out).toMatchObject({ ok: false });
  });
});
