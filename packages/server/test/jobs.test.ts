import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FakeZ1 } from "makera-z1/sim";
import type { JobState } from "@spindlemate/protocol";
import { DEFAULT_DRIVER_OPTIONS, MachineDriver } from "../src/driver.js";
import { estimateJob } from "../src/analyze.js";
import { JobService } from "../src/jobs.js";
import { Library, sanitizeName } from "../src/library.js";
import { Store } from "../src/store.js";
import { tcpTransport } from "makera-z1/node";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function until(fn: () => boolean, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error("timeout");
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function setup() {
  const fake = new FakeZ1({ tcpPort: 0, playDurationMs: 1200 });
  const { tcpPort } = await fake.start();
  cleanups.push(() => fake.stop());
  const driver = new MachineDriver({ ...DEFAULT_DRIVER_OPTIONS, host: "127.0.0.1", port: tcpPort, transport: tcpTransport, readOnly: false, discoveryPort: undefined });
  cleanups.push(() => driver.stop());
  driver.start();
  await until(() => driver.connection === "connected" && driver.lastStatus !== undefined);
  const store = new Store(":memory:");
  const library = new Library(store.db, mkdtempSync(join(tmpdir(), "mc-lib-")), (t) => ({
    lines: t.split("\n").length,
    bounds: undefined,
    estimatedSec: 0,
    tools: [],
    wcs: [],
    spindleMax: 0,
    warnings: 0,
    errors: 0,
  }));
  const jobs = new JobService(driver, library, 1500);
  const phases: JobState["phase"][] = [];
  jobs.on("job", (j) => {
    if (phases[phases.length - 1] !== j.phase) phases.push(j.phase);
  });
  const notes: string[] = [];
  jobs.on("notify", (_l, title) => notes.push(title));
  return { fake, driver, library, jobs, phases, notes };
}

const GCODE = new TextEncoder().encode(Array.from({ length: 200 }, (_, i) => `G1 X${-i * 0.1} F500`).join("\n"));

describe("JobService vs fake-z1", () => {
  it("a job playing across a server restart keeps its file name; one that ended meanwhile says so", async () => {
    const { driver, library, jobs, fake } = await setup();
    const mem = new Map<string, JobState>();
    const memory = { load: () => mem.get("job"), save: (s: JobState) => void mem.set("job", s) };
    const first = new JobService(driver, library, 1500, memory);
    await driver.home("ui");
    await until(() => fake.homed && driver.lastStatus?.state === "Idle");
    const f = library.add("my part.nc", GCODE);
    await first.runLibraryFile(f.id, "ui");
    await until(() => first.state.phase === "running");
    // The server restarts while the machine plays the file.
    const second = new JobService(driver, library, 1500, memory);
    await until(() => second.state.phase === "running");
    expect(second.state).toMatchObject({ path: "/sd/gcodes/my part.nc", libraryId: f.id, message: undefined });
    await until(() => second.state.phase === "done");
    void jobs;
    // A job that was active in memory but the machine is idle: it ended while the server was down.
    mem.set("job", { ...second.state, phase: "running" });
    const third = new JobService(driver, library, 1500, memory);
    const notes: string[] = [];
    third.on("notify", (_l, _t, body) => notes.push(body ?? ""));
    await until(() => third.state.message !== undefined);
    expect(third.state.phase).toBe("idle");
    expect(notes).toEqual(["my part.nc ended while the server was restarting, so it couldn't see how"]);
  });

  it("uploads and runs a library file to completion", async () => {
    const { driver, library, jobs, phases, notes, fake } = await setup();
    await driver.home("ui");
    await until(() => fake.homed && driver.lastStatus?.state === "Idle");
    const f = library.add("my part.nc", GCODE);
    expect(f.stats?.lines).toBe(200);
    await jobs.runLibraryFile(f.id, "ui");
    await until(() => jobs.state.phase === "done");
    expect(phases).toEqual(["uploading", "starting", "running", "done"]);
    expect(notes).toContain("Job finished");
    expect(fake.readFile("/sd/gcodes/my part.nc")).toBeDefined();
  });

  it("a file a plan plays (a raw play line) keeps its name and library file", async () => {
    const { driver, library, jobs, phases, fake } = await setup();
    await driver.home("ui");
    await until(() => fake.homed && driver.lastStatus?.state === "Idle");
    const f = library.add("plate one.nc", GCODE);
    await driver.upload("/sd/gcodes/plate_one.nc", library.bytes(f.id));
    await driver.command("play /sd/gcodes/plate_one.nc", "copilot", { expectReply: false });
    await until(() => jobs.state.phase === "running");
    expect(jobs.state).toMatchObject({ path: "/sd/gcodes/plate_one.nc", libraryId: f.id, message: undefined });
    await until(() => jobs.state.phase === "done");
    expect(phases).toEqual(["running", "done"]);
  });

  it("a job carries its file's time estimate, whether it uploads the file or adopts a play", async () => {
    const { driver, library, fake } = await setup();
    const jobs = new JobService(driver, library, 1500, undefined, estimateJob);
    await driver.home("ui");
    await until(() => fake.homed && driver.lastStatus?.state === "Idle");
    const f = library.add("est.nc", GCODE);
    await jobs.runLibraryFile(f.id, "ui");
    await until(() => jobs.state.phase === "running");
    const est = jobs.state.estimate;
    expect(est?.totalSec).toBeGreaterThan(0);
    expect(est?.curve[0]).toEqual([0, 0]);
    expect(est?.curve.at(-1)?.[0]).toBe(200);
    await until(() => jobs.state.phase === "done");
    await driver.command("play /sd/gcodes/est.nc", "copilot", { expectReply: false });
    await until(() => jobs.state.phase === "running");
    expect(jobs.state.estimate).toEqual(est);
    await until(() => jobs.state.phase === "done");
  });

  it("fails clearly when play is ignored (not homed)", async () => {
    const { library, jobs } = await setup();
    const f = library.add("a.nc", GCODE);
    await jobs.runLibraryFile(f.id, "ui");
    await until(() => jobs.state.phase === "failed");
    expect(jobs.state.message).toMatch(/homed/);
  });

  it("a failed job's toast has a topic, and the next job takes it down", async () => {
    const { driver, library, jobs, fake } = await setup();
    const topics: (string | undefined)[] = [];
    const resolved: string[] = [];
    jobs.on("notify", (_l, _t, _b, topic) => topics.push(topic));
    jobs.on("resolved", (t) => resolved.push(t));
    const f = library.add("a.nc", GCODE);
    await jobs.runLibraryFile(f.id, "ui");
    await until(() => jobs.state.phase === "failed");
    expect(topics).toEqual(["job:ended"]);
    expect(resolved).toEqual([]);
    await driver.home("ui");
    await until(() => fake.homed && driver.lastStatus?.state === "Idle");
    await jobs.runLibraryFile(f.id, "ui");
    await until(() => jobs.state.phase === "running");
    expect(resolved).toEqual(["job:ended"]);
    await jobs.abort("ui");
  });

  it("pause, resume, abort", async () => {
    const { driver, library, jobs, fake } = await setup();
    await driver.home("ui");
    await until(() => fake.homed && driver.lastStatus?.state === "Idle");
    const f = library.add("b.nc", GCODE);
    await jobs.runLibraryFile(f.id, "ui");
    await until(() => jobs.state.phase === "running");
    await jobs.pause("ui");
    await until(() => jobs.state.phase === "paused");
    await jobs.resume("ui");
    await until(() => jobs.state.phase === "running");
    await jobs.abort("ui");
    expect(jobs.state.phase).toBe("aborted");
  });

  it("Resume after a feed hold sends cycle start (resume only ends a suspend)", async () => {
    const { driver, library, jobs, fake } = await setup();
    await driver.home("ui");
    await until(() => fake.homed && driver.lastStatus?.state === "Idle");
    const f = library.add("h.nc", GCODE);
    await jobs.runLibraryFile(f.id, "ui");
    await until(() => jobs.state.phase === "running");
    driver.realtime("hold", "ui");
    await until(() => driver.lastStatus?.state === "Hold" && jobs.state.phase === "paused");
    fake.realtimeSeen.length = 0;
    await jobs.resume("ui");
    await until(() => driver.lastStatus?.state === "Run" && jobs.state.phase === "running");
    expect(fake.realtimeSeen).toContain(0x7e);
    expect(fake.received).not.toContain("resume");
    await jobs.abort("ui");
  });

  it("refuses to start when a job is active or machine not idle", async () => {
    const { fake, driver, library, jobs } = await setup();
    fake.setState("Tool");
    await until(() => driver.lastStatus?.state === "Tool");
    const f = library.add("c.nc", GCODE);
    await expect(jobs.runLibraryFile(f.id, "ui")).rejects.toThrow(/Idle/);
  });

  it("sanitizes names", () => {
    expect(sanitizeName("../../etc/passwd")).toBe("passwd.nc");
    expect(sanitizeName("part (v2).nc")).toBe("part _v2_.nc");
  });
});
