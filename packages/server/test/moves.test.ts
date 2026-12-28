/**
 * Manual moves: "Go to" (Studio's quick moves: raise Z, work home, park, anchors, a work X/Y) and the
 * shared "Move by" helpers. Pure rules, then the WS message against fake-z1 (real app + driver).
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { FakeZ1 } from "makera-z1/sim";
import { DEFAULT_SAFETY_CONFIG, goToBlock, goToLines, outsideTravel, parseAmount, workToMachineXY, type ClientMessage, type ServerMessage } from "@spindlemate/protocol";
import { buildApp } from "../src/app.js";
import { Auth } from "../src/auth.js";
import { CameraBroker, type CameraSource } from "../src/camera.js";
import { DEFAULT_DRIVER_OPTIONS, MachineDriver } from "../src/driver.js";
import { JobService } from "../src/jobs.js";
import { Library } from "../src/library.js";
import { Settings } from "../src/settings.js";
import { Store } from "../src/store.js";
import { tcpTransport } from "makera-z1/node";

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
  const fake = new FakeZ1({ tcpPort: 0, speedMmPerSec: 30 });
  const { tcpPort } = await fake.start();
  cleanups.push(() => fake.stop());
  const driver = new MachineDriver({ ...DEFAULT_DRIVER_OPTIONS, host: "127.0.0.1", port: tcpPort, transport: tcpTransport, readOnly: false, discoveryPort: undefined });
  cleanups.push(() => driver.stop());
  const store = new Store(":memory:");
  cleanups.push(() => store.close());
  const library = new Library(store.db, mkdtempSync(join(tmpdir(), "mc-lib-")), () => undefined);
  const jobs = new JobService(driver, library);
  const settings = new Settings(store.db);
  const app = await buildApp({
    driver,
    store,
    library,
    jobs,
    settings,
    auth: new Auth(store.db, settings),
    camera: new CameraBroker(new NullSource()),
    webDist: undefined,
    jogHeartbeatTimeoutMs: 600,
    logger: false,
    manualLock: () => undefined,
  });
  await app.listen({ host: "127.0.0.1", port: 0 });
  cleanups.push(() => app.close());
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
  const near = (v: number | undefined, want: number) => v !== undefined && Math.abs(v - want) < 0.01;
  const idleAt = (x: number, y: number, z: number) => () => {
    const s = driver.lastStatus;
    return s?.state === "Idle" && near(s.mpos.x, x) && near(s.mpos.y, y) && near(s.mpos.z, z);
  };
  return { fake, driver, send, errors, home, idleAt };
}

describe("Go to rules (pure)", () => {
  it("each target's lines; Z always goes up first", () => {
    expect(goToLines({ target: "zTop" }, -1)).toEqual(["G53 G0 Z-1"]);
    expect(goToLines({ target: "park" }, -1)).toEqual(["M496.1"]);
    expect(goToLines({ target: "workHome" }, -1)).toEqual(["M496.2"]);
    expect(goToLines({ target: "anchor1" }, -1)).toEqual(["M496.3"]);
    expect(goToLines({ target: "anchor2" }, -1)).toEqual(["M496.4"]);
    // not M496.5: on the Z1 it only moves when an A value comes with X/Y
    expect(goToLines({ target: "workXY", x: 12.5, y: -3 }, -2)).toEqual(["G53 G0 Z-2", "G90 G0 X12.5 Y-3"]);
    expect(() => goToLines({ target: "workXY", x: 1 }, -1)).toThrow(/needs both an X and a Y/);
  });

  it("refuses unless Idle, homed and no job; checks a work X/Y against the travel", () => {
    expect(goToBlock({ state: "Idle", homed: true, jobActive: false })).toBeUndefined();
    expect(goToBlock({ state: "Idle", homed: false, jobActive: false })).toMatch(/Home the machine first/);
    expect(goToBlock({ state: "Run", homed: true, jobActive: false })).toMatch(/must be Idle \(it is Run\)/);
    expect(goToBlock({ state: "Idle", homed: true, jobActive: true })).toMatch(/A job is active/);
    const m = workToMachineXY(10, 20, { x: -100, y: -100, z: -5 }, { x: 0, y: 0, z: 0 });
    expect(m).toEqual({ x: -90, y: -80 });
    expect(outsideTravel(m!, DEFAULT_SAFETY_CONFIG.travel)).toBeUndefined();
    expect(outsideTravel({ x: 500, y: -10 }, DEFAULT_SAFETY_CONFIG.travel)).toMatch(/outside the machine's travel: X \(machine 500/);
  });

  it("Move by: typed amounts", () => {
    expect(parseAmount("55")).toBe(55);
    expect(parseAmount("+55")).toBe(55);
    expect(parseAmount("-12.5")).toBe(-12.5);
    expect(parseAmount("−3")).toBe(-3);
    expect(parseAmount(".5")).toBe(0.5);
    expect(parseAmount("0")).toBeUndefined();
    expect(parseAmount("5mm")).toBeUndefined();
    expect(parseAmount("")).toBeUndefined();
  });
});

describe("Go to over WS (fake-z1)", () => {
  it("refused before homing; then a work X/Y raises Z first and lands exactly", async () => {
    const { fake, driver, send, errors, home, idleAt } = await setup();
    send({ type: "goTo", target: "workHome" });
    await until(() => errors().some((e) => /Go to refused: Home the machine first/.test(e)));
    expect(fake.received).not.toContain("M496.2");

    await home();
    await driver.command("G91 G0 Z-12", "ui");
    await driver.command("G90", "ui");
    await until(idleAt(-1, -1, -13));
    send({ type: "goTo", target: "workXY", x: -20, y: -30 });
    // Z first: X/Y don't change until Z is back at the top
    let zFirst = true;
    const watch = setInterval(() => {
      const s = driver.lastStatus;
      if (s && s.mpos.z < -1.5 && (s.mpos.x < -1.5 || s.mpos.y < -1.5)) zFirst = false;
    }, 20);
    await until(idleAt(-20, -30, -1), 10000);
    clearInterval(watch);
    expect(zFirst).toBe(true);
    expect(fake.received).toEqual(expect.arrayContaining(["G53 G0 Z-1", "G90 G0 X-20 Y-30"]));
  });

  it("work home goes to the active work origin; off the machine (unset origin, or a far X/Y) is refused", async () => {
    const { fake, driver, send, errors, home, idleAt } = await setup();
    await home();
    // the fake's work origin starts at machine 0,0: past the X/Y limits
    send({ type: "goTo", target: "workHome" });
    await until(() => errors().some((e) => /Go to refused: That's outside the machine's travel.*is the work origin set\?/.test(e)));
    expect(fake.received).not.toContain("M496.2");
    await driver.command("G90 G0 X-30 Y-40", "ui");
    await until(idleAt(-30, -40, -1));
    await driver.command("G10 L20 P0 X0 Y0", "ui");
    await driver.command("G53 G0 X-10 Y-10", "ui");
    await until(idleAt(-10, -10, -1));
    send({ type: "goTo", target: "workHome" });
    await until(idleAt(-30, -40, -1));
    expect(fake.received).toContain("M496.2");

    send({ type: "goTo", target: "workXY", x: 100, y: 0 });
    await until(() => errors().some((e) => /Go to refused: That's outside the machine's travel: X \(machine 70/.test(e)));
    expect(fake.received).not.toContain("G90 G0 X100 Y0");
  });
});
