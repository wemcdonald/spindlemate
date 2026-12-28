/**
 * Manual tool changes (Z1, no ATC): the Tool menu's change / measure / Continue over WS, the job
 * strip's Continue at a file's M6, and a plan step that changes tools. Real app + WS + driver +
 * fake-z1. Firmware: `M6 Tn` waits in state Tool until `M490.2` (or the front button); `resume`
 * does not end that wait.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { FakeZ1 } from "makera-z1/sim";
import { DEFAULT_SAFETY_CONFIG, parseProbeLine, type ClientMessage, type ServerMessage } from "@spindlemate/protocol";
import { buildApp } from "../src/app.js";
import { Auth } from "../src/auth.js";
import { CameraBroker, type CameraSource } from "../src/camera.js";
import { DEFAULT_DRIVER_OPTIONS, MachineDriver } from "../src/driver.js";
import { JobService } from "../src/jobs.js";
import { Library } from "../src/library.js";
import { Settings } from "../src/settings.js";
import { Store } from "../src/store.js";
import { tcpTransport } from "makera-z1/node";
import { PlanService } from "../src/plans.js";
import { safetyClassifier } from "../src/classifier.js";
import { liveSnapshot } from "../src/snapshot.js";
import { MachineStateService } from "../src/machineState.js";
import { toolChangeLine, toolContinueLine, toolMeasureLine, type ToolContext } from "../src/toolChange.js";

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

class NullSource implements CameraSource {
  start(): void {}
  stop(): void {}
}

async function setup() {
  const fake = new FakeZ1({ tcpPort: 0, speedMmPerSec: 30, playDurationMs: 1500, tool: 1 });
  const { tcpPort } = await fake.start();
  cleanups.push(() => fake.stop());
  const driver = new MachineDriver({ ...DEFAULT_DRIVER_OPTIONS, host: "127.0.0.1", port: tcpPort, transport: tcpTransport, readOnly: false, discoveryPort: undefined });
  cleanups.push(() => driver.stop());
  const store = new Store(":memory:");
  cleanups.push(() => store.close());
  const library = new Library(store.db, mkdtempSync(join(tmpdir(), "mc-lib-")), () => undefined);
  const jobs = new JobService(driver, library);
  const settings = new Settings(store.db);
  const auth = new Auth(store.db, settings);
  const plans: PlanService = new PlanService({
    driver,
    store,
    classifier: safetyClassifier,
    safety: () => DEFAULT_SAFETY_CONFIG,
    approvalMode: () => "plan_with_checkpoints",
    snapshot: () => liveSnapshot(driver, state),
    parseProbe: parseProbeLine,
    idleTimeoutMs: 1000,
  });
  const state: MachineStateService = new MachineStateService({ driver, store, plans });
  cleanups.push(() => state.stop());
  const app = await buildApp({
    driver,
    store,
    library,
    jobs,
    settings,
    auth,
    camera: new CameraBroker(new NullSource()),
    webDist: undefined,
    jogHeartbeatTimeoutMs: 600,
    logger: false,
    manualLock: () => (plans.active?.status === "running" ? `Plan "${plans.active.title}" is running` : undefined),
  });
  await app.listen({ host: "127.0.0.1", port: 0 });
  cleanups.push(() => app.close());
  state.start();
  driver.start();
  await until(() => driver.connection === "connected" && driver.lastStatus !== undefined);
  const addr = app.server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  const msgs: ServerMessage[] = [];
  ws.on("message", (raw) => msgs.push(JSON.parse(String(raw)) as ServerMessage));
  await new Promise<void>((r, j) => ws.once("open", () => r()).once("error", j));
  cleanups.push(() => ws.close());
  const send = (m: ClientMessage) => ws.send(JSON.stringify(m));
  const errors = () => msgs.flatMap((m) => (m.type === "error" ? [m.message] : []));
  const home = async () => {
    await driver.home("ui");
    await until(() => driver.homed === true && driver.lastStatus?.state === "Idle");
  };
  return { fake, driver, plans, jobs, msgs, send, errors, home, store };
}

describe("tool change rules (pure)", () => {
  const idle = (tool: number, homed = true): ToolContext => ({
    status: { state: "Idle", tool: { number: tool, tlo: 0, extra: [-1] } } as ToolContext["status"],
    homed,
    jobActive: false,
  });
  it("changes, measures and continues only when it makes sense", () => {
    expect(toolChangeLine(3, idle(1))).toBe("M6 T3");
    expect(toolChangeLine(0, idle(1))).toBe("M6 T0");
    expect(toolChangeLine(9999, idle(1))).toBe("M6 T9999");
    expect(() => toolChangeLine(3, idle(3))).toThrow(/already in the spindle.*Measure/);
    expect(() => toolChangeLine(150, idle(1))).toThrow(/T0 \(wired probe\), T1 to T99, or T9999/);
    expect(() => toolChangeLine(3, idle(1, false))).toThrow(/Home the machine first/);
    expect(() => toolChangeLine(3, { ...idle(1), jobActive: true })).toThrow(/A job is active/);
    expect(toolMeasureLine(idle(2))).toBe("M491");
    expect(() => toolMeasureLine(idle(-1))).toThrow(/No tool is registered/);
    expect(() => toolContinueLine(idle(1))).toThrow(/isn't waiting/);
    const waiting = { ...idle(-1), status: { state: "Tool", tool: { number: -1, tlo: 0, extra: [3] } } as ToolContext["status"] };
    expect(toolContinueLine(waiting)).toBe("M490.2");
  });
});

describe("tool change over WS (fake-z1)", () => {
  it("Tool menu: M6 waits in Tool, Continue sends M490.2 and the new tool is registered and measured", async () => {
    const { fake, driver, send, errors, home, store } = await setup();
    send({ type: "toolChange", tool: 3 });
    await until(() => errors().length === 1);
    expect(errors()[0]).toMatch(/Home the machine first/);
    await home();
    send({ type: "toolContinue" });
    await until(() => errors().length === 2);
    expect(errors()[1]).toMatch(/isn't waiting for a tool change/);
    send({ type: "toolChange", tool: 3 });
    await until(() => driver.lastStatus?.state === "Tool" && driver.lastStatus.tool?.extra[0] === 3);
    expect(driver.lastStatus?.tool?.number).toBe(-1); // spindle marked empty until measured
    send({ type: "toolContinue" });
    await until(() => driver.lastStatus?.state === "Idle" && driver.lastStatus.tool?.number === 3);
    expect(fake.received).toEqual(expect.arrayContaining(["M6 T3", "M490.2"]));
    expect(fake.received).not.toContain("resume");
    // the same tool again: refused (M6 would do nothing); measure instead
    send({ type: "toolChange", tool: 3 });
    await until(() => errors().length === 3);
    expect(errors()[2]).toMatch(/already in the spindle/);
    send({ type: "toolMeasure" });
    await until(() => fake.received.includes("M491"));
    const lines = store.recent().flatMap((e) => (e.type === "command" ? [(e.payload as { line: string }).line] : []));
    expect(lines).toEqual(expect.arrayContaining(["M6 T3", "M490.2", "M491"]));
  });

  it("probes: wired probe is T0, 3D probe is T9999", async () => {
    const { fake, driver, send, home } = await setup();
    await home();
    send({ type: "toolChange", tool: 9999 });
    await until(() => driver.lastStatus?.state === "Tool" && driver.lastStatus.tool?.extra[0] === 9999);
    send({ type: "toolContinue" });
    await until(() => driver.lastStatus?.state === "Idle" && driver.lastStatus.tool?.number === 9999);
    send({ type: "toolChange", tool: 0 });
    await until(() => driver.lastStatus?.state === "Tool" && driver.lastStatus.tool?.extra[0] === 0);
    send({ type: "toolContinue" });
    await until(() => driver.lastStatus?.state === "Idle" && driver.lastStatus.tool?.number === 0);
    expect(fake.received.filter((l) => l === "M490.2")).toHaveLength(2);
  });

  it("job: a file's M6 stops in Tool; the job strip's Continue (jobResume) sends M490.2, not resume", async () => {
    const { fake, driver, jobs, send, errors, home } = await setup();
    await home();
    const file = Array.from({ length: 100 }, (_, i) => (i === 49 ? "M6 T4" : `G1 X${-i * 0.1} F500`)).join("\n");
    await driver.upload("/sd/gcodes/tc.nc", new TextEncoder().encode(file));
    await jobs.runSdFile("/sd/gcodes/tc.nc", "ui");
    await until(() => jobs.state.phase === "toolchange");
    expect(driver.lastStatus?.tool?.extra[0]).toBe(4);
    send({ type: "jobResume" });
    await until(() => jobs.state.phase === "running" || jobs.state.phase === "done");
    await until(() => jobs.state.phase === "done");
    expect(driver.lastStatus?.tool?.number).toBe(4);
    expect(fake.received).toContain("M490.2");
    expect(fake.received).not.toContain("resume");
    expect(errors()).toEqual([]);
  });

  it("plan: a step's M6 waits as long as the swap takes, and Continue works while the plan runs", async () => {
    const { driver, plans, send, errors, home } = await setup();
    await home();
    const p = await plans.submit({ title: "switch to T2", summary: "", steps: [{ description: "Change to T2", gcode: ["M6 T2"] }] }, "ui");
    await plans.approve(p.id);
    await until(() => p.status === "paused" && p.pause?.kind === "confirm"); // the classifier asks before M6
    plans.continue(p.id);
    await until(() => driver.lastStatus?.state === "Tool");
    await new Promise((r) => setTimeout(r, 1800)); // longer than the plan's idle timeout (1 s)
    expect(p.status).toBe("running");
    send({ type: "toolContinue" }); // not blocked by the plan's manual-control lock
    await until(() => p.status === "done");
    expect(driver.lastStatus?.tool?.number).toBe(2);
    expect(errors()).toEqual([]);
  });
});
