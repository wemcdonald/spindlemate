/**
 * Settings → Camera writes the Z1's config.txt: read, back up, config-set, read back, log.
 * Real driver + fake-z1, and the HTTP routes through buildApp.
 */
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FakeZ1 } from "fake-z1";
import { CAMERA_STREAM_KEY, type MachineConfigChange, type MachineConfigValues } from "@mc/protocol";
import { buildApp } from "../src/app.js";
import { Auth } from "../src/auth.js";
import { CameraBroker, type CameraSource } from "../src/camera.js";
import { DEFAULT_DRIVER_OPTIONS, MachineDriver } from "../src/driver.js";
import { JobService } from "../src/jobs.js";
import { Library } from "../src/library.js";
import { MachineConfigService } from "../src/machineConfig.js";
import { Settings } from "../src/settings.js";
import { Store } from "../src/store.js";
import { tcpTransport } from "../src/transport.js";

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

async function setup(o: { lock?: string; readOnly?: boolean } = {}) {
  const fake = new FakeZ1({ tcpPort: 0 });
  const { tcpPort } = await fake.start();
  cleanups.push(() => fake.stop());
  const driver = new MachineDriver({ ...DEFAULT_DRIVER_OPTIONS, host: "127.0.0.1", port: tcpPort, transport: tcpTransport, readOnly: o.readOnly ?? false, discoveryPort: undefined });
  const store = new Store(":memory:");
  cleanups.push(() => store.close());
  cleanups.push(() => driver.stop()); // before the store closes: the driver logs as it goes
  const settings = new Settings(store.db);
  const library = new Library(store.db, mkdtempSync(join(tmpdir(), "mc-lib-")), () => undefined);
  const backupDir = join(mkdtempSync(join(tmpdir(), "mc-cfg-")), "backups");
  const texts: string[] = [];
  driver.on("text", (t) => texts.push(t));
  const machineConfig = new MachineConfigService({ driver, store, backupDir, manualLock: () => o.lock });
  const app = await buildApp({
    driver,
    store,
    library,
    jobs: new JobService(driver, library),
    settings,
    auth: new Auth(store.db, settings),
    camera: new CameraBroker(new NullSource()),
    webDist: undefined,
    jogHeartbeatTimeoutMs: 400,
    logger: false,
    machineConfig,
  });
  cleanups.push(() => app.close());
  driver.start();
  await until(() => driver.connection === "connected" && driver.lastStatus?.state === "Idle");
  const json = async <T>(method: "GET" | "PUT", url: string, body?: unknown) => {
    const res = await app.inject({ method, url, ...(body !== undefined ? { payload: body as object } : {}) });
    return { status: res.statusCode, body: JSON.parse(res.body) as T };
  };
  return { fake, driver, store, backupDir, json, texts };
}

describe("machine config (Settings → Camera stream size)", () => {
  it("reads the stream size, writes a new one after backing up config.txt, and logs it", async () => {
    const { fake, store, backupDir, json, texts } = await setup();
    const r = await json<MachineConfigValues>("GET", `/api/machine-config?key=${CAMERA_STREAM_KEY}`);
    expect(r.body.values).toEqual([{ key: CAMERA_STREAM_KEY, value: "11" }]);

    const w = await json<MachineConfigChange>("PUT", "/api/machine-config", { key: CAMERA_STREAM_KEY, value: "13" });
    expect(w.status).toBe(200);
    expect(w.body).toMatchObject({ key: CAMERA_STREAM_KEY, before: "11", after: "13", changed: true });
    expect(fake.config[CAMERA_STREAM_KEY]).toBe("13");
    // the backup holds the old value, and the whole file didn't flood the console
    expect(w.body.backup?.startsWith(backupDir)).toBe(true);
    expect(readFileSync(w.body.backup!, "utf8")).toContain(`${CAMERA_STREAM_KEY} 11`);
    expect(texts.some((t) => t.includes("user_setting_start"))).toBe(false);
    expect(store.recent().find((e) => e.type === "machine_config_changed")?.payload).toMatchObject({ key: CAMERA_STREAM_KEY, before: "11", after: "13" });

    // the same value again: nothing written, no backup
    const again = await json<MachineConfigChange>("PUT", "/api/machine-config", { key: CAMERA_STREAM_KEY, value: 13 });
    expect(again.body.changed).toBe(false);
    expect(again.body.backup).toBeUndefined();
  });

  it("waits out a pause mid-file when backing up, and says what it got when the read is short", async () => {
    const { fake, json, store } = await setup();
    fake.configCatGapMs = 800; // longer than the usual 250 ms reply gap
    const w = await json<MachineConfigChange>("PUT", "/api/machine-config", { key: CAMERA_STREAM_KEY, value: "12" });
    expect(w.status).toBe(200);
    expect(readFileSync(w.body.backup!, "utf8").trim().split("\n").length).toBeGreaterThanOrEqual(15);

    fake.failCat = true;
    const bad = await json<{ error: string }>("PUT", "/api/machine-config", { key: CAMERA_STREAM_KEY, value: "13" });
    expect(bad.status).toBe(502);
    expect(bad.body.error).toMatch(/couldn't back up config.txt first, so nothing was changed \(the read gave 1 line, starting "File not found/);
    expect(fake.config[CAMERA_STREAM_KEY]).toBe("12");
    expect(store.recent().find((e) => e.type === "config_backup_failed")?.payload).toMatchObject({ lines: 1 });
  });

  it("refuses other keys, other sizes and key-shaped injections", async () => {
    const { fake, json, backupDir } = await setup();
    expect((await json("PUT", "/api/machine-config", { key: CAMERA_STREAM_KEY, value: "16" })).status).toBe(400);
    expect((await json("PUT", "/api/machine-config", { key: "mainboard.video_rec_framesize", value: "12" })).status).toBe(400);
    expect((await json("PUT", "/api/machine-config", { key: "coordinate.anchor1_x", value: "0" })).status).toBe(400);
    expect((await json("PUT", "/api/machine-config", { key: CAMERA_STREAM_KEY, value: "12\nM3" })).status).toBe(400);
    expect((await json("GET", "/api/machine-config?key=a%20b")).status).toBe(400);
    expect(fake.config[CAMERA_STREAM_KEY]).toBe("11");
    expect(existsSync(backupDir)).toBe(false);
  });

  it("refuses while a plan runs, in read-only mode, and unless the machine is Idle", async () => {
    const locked = await setup({ lock: 'Plan "probe" is running' });
    expect(await locked.json("PUT", "/api/machine-config", { key: CAMERA_STREAM_KEY, value: "12" })).toMatchObject({ status: 409, body: { error: /plan runs/ } });

    const ro = await setup({ readOnly: true });
    expect(await ro.json("PUT", "/api/machine-config", { key: CAMERA_STREAM_KEY, value: "12" })).toMatchObject({ status: 409, body: { error: /read-only/ } });
    expect((await ro.json<MachineConfigValues>("GET", `/api/machine-config?key=${CAMERA_STREAM_KEY}`)).body.values[0]?.value).toBe("11");

    const busy = await setup();
    busy.fake.setState("Alarm");
    await until(() => busy.driver.lastStatus?.state === "Alarm");
    expect(await busy.json("PUT", "/api/machine-config", { key: CAMERA_STREAM_KEY, value: "12" })).toMatchObject({ status: 409, body: { error: /must be Idle/ } });
    expect(busy.fake.config[CAMERA_STREAM_KEY]).toBe("11");
  });
});
