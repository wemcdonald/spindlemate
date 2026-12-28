import { afterEach, describe, expect, it } from "vitest";
import { FakeZ1 } from "makera-z1/sim";
import WebSocket from "ws";
import { DEFAULT_SAFETY_CONFIG, type ServerMessage } from "@spindlemate/protocol";
import { buildApp } from "../src/app.js";
import { DEFAULT_DRIVER_OPTIONS, MachineDriver, ReadOnlyError, type HomedRecord } from "../src/driver.js";
import { Store } from "../src/store.js";
import { Library } from "../src/library.js";
import { JobService } from "../src/jobs.js";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tcpTransport } from "makera-z1/node";
import { Settings } from "../src/settings.js";
import { Auth } from "../src/auth.js";
import { CameraBroker, Z1CameraSource } from "../src/camera.js";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function setup(readOnly = false, opts: Partial<typeof DEFAULT_DRIVER_OPTIONS> = {}) {
  const fake = new FakeZ1({ tcpPort: 0 });
  const { tcpPort } = await fake.start();
  cleanups.push(() => fake.stop());
  const driver = new MachineDriver({
    ...DEFAULT_DRIVER_OPTIONS,
    host: "127.0.0.1",
    port: tcpPort,
    transport: tcpTransport,
    readOnly,
    discoveryPort: undefined,
    ...opts,
  });
  cleanups.push(() => driver.stop());
  driver.start();
  await until(() => driver.connection === "connected" && driver.lastStatus !== undefined);
  return { fake, driver };
}

async function until(fn: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error("timeout");
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe("MachineDriver vs fake-z1", () => {
  it("connects, polls status, reads identity", async () => {
    const { driver } = await setup();
    await until(() => driver.identity?.firmware !== undefined);
    expect(driver.identity?.model).toBe("Z1");
    expect(driver.lastStatus?.state).toBe("Idle");
  });

  it("collects command replies", async () => {
    const { driver } = await setup();
    const lines = await driver.command("ls -s /sd/gcodes", "ui");
    expect(lines.some((l) => /Load directory finished/.test(l))).toBe(true);
  });

  it("homes and step-jogs", async () => {
    const { driver } = await setup();
    await driver.home("ui");
    await until(() => driver.lastStatus?.state === "Idle" && driver.lastStatus.mpos.x === -1);
    await driver.jogStep("x", -5, 1000, "ui");
    await until(() => Math.abs((driver.lastStatus?.mpos.x ?? 0) + 6) < 0.01);
  });

  it("continuous jog streams $J steps (stock fw has no $J -c) and coasts only a little after release", async () => {
    const fake = new FakeZ1({ tcpPort: 0, speedMmPerSec: 1000 / 60 });
    const { tcpPort } = await fake.start();
    cleanups.push(() => fake.stop());
    const driver = new MachineDriver({ ...DEFAULT_DRIVER_OPTIONS, host: "127.0.0.1", port: tcpPort, transport: tcpTransport, readOnly: false, discoveryPort: undefined });
    cleanups.push(() => driver.stop());
    driver.start();
    await until(() => driver.connection === "connected" && driver.lastStatus !== undefined);
    await driver.home("ui");
    await until(() => driver.lastStatus?.mpos.x === -1 && driver.lastStatus.state === "Idle");
    await driver.jogStart("x", -1, 1000, "ui", DEFAULT_SAFETY_CONFIG.travel);
    await new Promise((r) => setTimeout(r, 1500));
    expect(driver.lastStatus?.state).toBe("Run");
    const atRelease = fake.mpos.x;
    expect(atRelease).toBeLessThan(-1 - 16.7 * 1.5 * 0.7); // kept moving close to feed the whole time
    driver.jogStop("ui");
    await until(() => driver.lastStatus?.state === "Idle", 3000);
    const coast = atRelease - fake.mpos.x;
    expect(coast).toBeGreaterThanOrEqual(0);
    expect(coast).toBeLessThan(16.7 * 0.6); // lead 0.3 s + chunk 0.15 s at 1000 mm/min, plus poll lag
    expect(fake.received.some((l) => /\$J -c/i.test(l))).toBe(false);
    expect(fake.received.filter((l) => /^\$J X-/.test(l)).length).toBeGreaterThan(5);
  });

  it("continuous jog stops at the travel limit without an alarm", async () => {
    const fake = new FakeZ1({ tcpPort: 0, speedMmPerSec: 100 });
    const { tcpPort } = await fake.start();
    cleanups.push(() => fake.stop());
    const driver = new MachineDriver({ ...DEFAULT_DRIVER_OPTIONS, host: "127.0.0.1", port: tcpPort, transport: tcpTransport, readOnly: false, discoveryPort: undefined });
    cleanups.push(() => driver.stop());
    driver.start();
    await until(() => driver.connection === "connected" && driver.lastStatus !== undefined);
    fake.mpos = { x: -195, y: -10, z: -10 };
    await until(() => driver.lastStatus?.mpos.x === -195);
    await driver.jogStart("x", -1, 6000, "ui", DEFAULT_SAFETY_CONFIG.travel);
    await new Promise((r) => setTimeout(r, 1200));
    driver.jogStop("ui");
    await until(() => driver.lastStatus?.state === "Idle", 3000);
    expect(fake.mpos.x).toBeGreaterThanOrEqual(-206);
    expect(fake.mpos.x).toBeLessThan(-205.9);
    expect(driver.lastStatus?.haltReason).toBeUndefined();
  });

  it("remembers homed across a server restart, but not across a machine power cycle", async () => {
    const fake = new FakeZ1({ tcpPort: 0 });
    const { tcpPort } = await fake.start();
    cleanups.push(() => fake.stop());
    let rec: HomedRecord | undefined;
    const memory = { load: () => rec, save: (r: HomedRecord | undefined) => (rec = r) };
    const mk = () => {
      const d = new MachineDriver({ ...DEFAULT_DRIVER_OPTIONS, host: "127.0.0.1", port: tcpPort, transport: tcpTransport, readOnly: false, discoveryPort: undefined, homedMemory: memory });
      cleanups.push(() => d.stop());
      d.start();
      return d;
    };
    const d1 = mk();
    await until(() => d1.connection === "connected" && d1.identity?.serial !== undefined && d1.lastStatus !== undefined);
    expect(d1.homed).toBeUndefined();
    await d1.home("ui");
    await until(() => d1.homed === true);
    expect(rec?.serial).toBe("Z1012601H012189");
    await d1.stop();

    // server restart: same machine, still powered
    const d2 = mk();
    await until(() => d2.homed === true);
    expect(d2.homedRestored).toBe(true);
    await d2.stop();

    // machine power cycle: position back to 0,0,0
    fake.mpos = { x: 0, y: 0, z: 0 };
    const d3 = mk();
    await until(() => d3.identity?.serial !== undefined && d3.lastStatus !== undefined);
    await new Promise((r) => setTimeout(r, 400));
    expect(d3.homed).toBeUndefined();
    expect(rec).toBeUndefined();
  });

  it("enforces read-only mode before the wire", async () => {
    const { fake, driver } = await setup(true);
    await expect(driver.command("G0 X-10", "ui")).rejects.toBeInstanceOf(ReadOnlyError);
    await expect(driver.home("ui")).rejects.toBeInstanceOf(ReadOnlyError);
    expect(() => driver.realtime("hold", "ui")).toThrow(ReadOnlyError);
    expect((await driver.command("version", "ui")).join()).toMatch(/version/);
    expect(fake.homed).toBe(false);
  });

  it("goes stale on silence and recovers", async () => {
    const { fake, driver } = await setup(false, { staleMs: 400 });
    fake.goSilent(1200);
    await until(() => driver.connection === "stale");
    await until(() => driver.connection === "connected", 4000);
  });

  it("reconnects after drop", async () => {
    const { fake, driver } = await setup();
    fake.dropClients();
    await until(() => driver.connection !== "connected");
    await until(() => driver.connection === "connected", 6000);
  });

  it("release keeps it disconnected until reconnect", async () => {
    const { driver } = await setup();
    driver.release();
    expect(driver.connection).toBe("released");
    await new Promise((r) => setTimeout(r, 1500));
    expect(driver.connection).toBe("released");
    driver.reconnect();
    await until(() => driver.connection === "connected");
  });
});

describe("WebSocket gateway", () => {
  it("hello, command round-trip, and jog heartbeat stop", async () => {
    const { driver } = await setup();
    const store = new Store(":memory:");
    const library = new Library(store.db, mkdtempSync(join(tmpdir(), "mc-lib-")), () => undefined);
    const jobs = new JobService(driver, library);
    const settings = new Settings(store.db);
    const auth = new Auth(store.db, settings);
    const camera = new CameraBroker(new Z1CameraSource({ host: () => undefined }));
    const app = await buildApp({ driver, store, library, jobs, settings, auth, camera, webDist: undefined, jogHeartbeatTimeoutMs: 400, logger: false });
    await app.listen({ host: "127.0.0.1", port: 0 });
    cleanups.push(() => app.close());
    const addr = app.server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const msgs: ServerMessage[] = [];
    ws.on("message", (d) => msgs.push(JSON.parse(String(d)) as ServerMessage));
    await new Promise((r) => ws.once("open", r));
    cleanups.push(() => ws.close());
    await until(() => msgs.some((m) => m.type === "hello"));

    ws.send(JSON.stringify({ type: "command", line: "version" }));
    await until(() => msgs.some((m) => m.type === "console" && m.line.dir === "in" && /version =/.test(m.line.text)));

    ws.send(JSON.stringify({ type: "home" }));
    await until(() => driver.lastStatus?.mpos.x === -1 && driver.lastStatus.state === "Idle");
    ws.send(JSON.stringify({ type: "jogStart", axis: "x", direction: -1, feed: 1000 }));
    await until(() => (driver.lastStatus?.mpos.x ?? 0) < -2);
    // no heartbeats -> server stops jog: the position settles
    await new Promise((r) => setTimeout(r, 1500));
    const settled = driver.lastStatus?.mpos.x;
    await new Promise((r) => setTimeout(r, 500));
    expect(driver.lastStatus?.mpos.x).toBe(settled);
    expect(driver.lastStatus?.state).toBe("Idle");
    expect(store.recent().some((e) => e.type === "command")).toBe(true);
  });
});
