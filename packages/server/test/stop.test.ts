/**
 * Brief incident 12: a tool-change dialog left a run unstoppable from the UI. Stop and Hold must
 * always reach the machine: while a plan waits at a confirm prompt, while a job sits in Tool state,
 * and while an upload holds the wire. Real app + WS + driver + fake-z1.
 *
 * Also: the machine-state WS messages (toolState on connect, offsetChange, readoutExplanation,
 * probeCheck refused read-only).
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
import { Copilot } from "../src/copilot/copilot.js";
import { registerCopilot } from "../src/copilot/register.js";
import { MachineStateService } from "../src/machineState.js";
import { registerMachineState } from "../src/machineStatePlugin.js";
import { StubProvider } from "./support/scripted.js";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const HOLD = 0x21;
const RESET = 0x18;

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

async function setup(o: { readOnly?: boolean } = {}) {
  const fake = new FakeZ1({ tcpPort: 0, speedMmPerSec: 30, playDurationMs: 60_000, tool: 1 });
  const { tcpPort } = await fake.start();
  cleanups.push(() => fake.stop());
  const driver = new MachineDriver({ ...DEFAULT_DRIVER_OPTIONS, host: "127.0.0.1", port: tcpPort, transport: tcpTransport, readOnly: o.readOnly ?? false, discoveryPort: undefined });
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
    idleTimeoutMs: 10000,
  });
  const state: MachineStateService = new MachineStateService({ driver, store, plans });
  cleanups.push(() => state.stop());
  const toolDeps = { machine: driver, store, library, plans, machineState: state };
  const copilot = new Copilot({ store, plans, tools: toolDeps, provider: () => new StubProvider(), approvalMode: () => "plan_with_checkpoints" });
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
    plugins: [
      async (a, { broadcast }) => registerMachineState(a, { broadcast, state, plans }),
      async (a, { broadcast }) => registerCopilot(a, { broadcast, copilot, plans }),
    ],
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
  const errors = () => msgs.filter((m) => m.type === "error");
  return { fake, driver, plans, jobs, msgs, send, errors, state };
}

describe("Stop and Hold are never blocked", () => {
  it("while a plan is paused at a confirm prompt", async () => {
    const { fake, driver, plans, send, errors } = await setup();
    await driver.home("ui");
    await until(() => driver.homed === true && driver.lastStatus?.state === "Idle");
    const p = await plans.submit({ title: "descend", summary: "", steps: [{ description: "Lower 5 mm", gcode: ["G91 G0 Z-5", "G90"] }] }, "ui");
    await plans.approve(p.id);
    await until(() => p.status === "paused" && p.pause?.kind === "confirm");
    fake.realtimeSeen.length = 0;
    send({ type: "realtime", action: "hold" });
    send({ type: "realtime", action: "reset" });
    await until(() => fake.realtimeSeen.includes(HOLD) && fake.realtimeSeen.includes(RESET));
    send({ type: "planStop" });
    await until(() => p.status === "aborted");
    expect(errors()).toEqual([]);
  });

  it("while a job waits for a tool change (Tool state)", async () => {
    const { fake, driver, jobs, send, errors } = await setup();
    await driver.home("ui");
    await until(() => driver.homed === true && driver.lastStatus?.state === "Idle");
    await jobs.runSdFile("/sd/gcodes/TopClamp.nc", "ui");
    await until(() => driver.lastStatus?.state === "Run");
    fake.setState("Tool"); // the file's M6: machine waits for the swap
    await until(() => driver.lastStatus?.state === "Tool" && jobs.state.phase === "toolchange");
    fake.realtimeSeen.length = 0;
    send({ type: "realtime", action: "hold" });
    send({ type: "realtime", action: "reset" });
    await until(() => fake.realtimeSeen.includes(HOLD) && fake.realtimeSeen.includes(RESET));
    await until(() => fake.statusLine().startsWith("<Idle") && !fake.statusLine().includes("|P:")); // reset ended the job
    fake.setState("Tool");
    fake.realtimeSeen.length = 0;
    send({ type: "planStop" }); // Stop with no plan: hold + reset
    await until(() => fake.realtimeSeen.includes(HOLD) && fake.realtimeSeen.includes(RESET));
    expect(errors()).toEqual([]);
  });

  it("while an upload is in progress", async () => {
    const { fake, driver, send, errors } = await setup();
    fake.uploadBlockDelayMs = 150;
    const data = new Uint8Array(8192 * 12).fill(0x47);
    const up = driver.upload("/sd/gcodes/slow.nc", data);
    await until(() => driver.uploading);
    fake.realtimeSeen.length = 0;
    send({ type: "realtime", action: "hold" });
    send({ type: "realtime", action: "reset" });
    send({ type: "planStop" });
    await until(() => fake.realtimeSeen.filter((b) => b === HOLD).length >= 2 && fake.realtimeSeen.filter((b) => b === RESET).length >= 2);
    expect(driver.uploading).toBe(true); // Stop got through while the upload still held the wire
    expect(errors()).toEqual([]);
    await up.catch(() => undefined);
  });
});

describe("machine state over WS", () => {
  it("sends toolState on connect, broadcasts offsetChange, answers explainReadout", async () => {
    const { fake, msgs, send, state } = await setup();
    await until(() => state.tool.readAt !== undefined);
    expect(msgs.find((m) => m.type === "toolState")).toMatchObject({ type: "toolState", tool: { tool: 1 }, probe: { registered: false } });
    send({ type: "command", line: "G10 L20 P0 X0" });
    await until(() => msgs.some((m) => m.type === "offsetChange"));
    const oc = msgs.find((m) => m.type === "offsetChange");
    expect(oc).toMatchObject({ change: { cause: { kind: "command", line: "G10 L20 P0 X0", source: "ui" } } });
    send({ type: "explainReadout", axis: "x" });
    await until(() => msgs.some((m) => m.type === "readoutExplanation"));
    const ex = msgs.find((m) => m.type === "readoutExplanation");
    expect(ex?.type === "readoutExplanation" && ex.explanation.equation).toMatch(/^work X 0\.000 = machine -10\.000 − G54 -10\.000$/);
    fake.tool = 9999;
    await until(() => msgs.some((m) => m.type === "toolState" && m.probe.registered));
  });

  it("probeCheck and probeRegister are refused read-only", async () => {
    const { msgs, send, state, fake } = await setup({ readOnly: true });
    fake.tool = 9999;
    await until(() => state.probe.registered);
    send({ type: "probeCheck" });
    await until(() => msgs.some((m) => m.type === "error"));
    expect(msgs.find((m) => m.type === "error")).toMatchObject({ message: expect.stringMatching(/read-only/) });
    // probeRegister is a plan (relabel + M491 measure): it goes through the classifier (here: not
    // homed, so M491 is blocked) and a read-only server never lets a plan be approved anyway.
    send({ type: "probeRegister", probe: "3d" });
    await until(() => msgs.filter((m) => m.type === "error").length >= 2);
    expect(msgs.filter((m) => m.type === "error")[1]).toMatchObject({ message: expect.stringMatching(/^Register probe: .*not homed/s) });
  });
});
