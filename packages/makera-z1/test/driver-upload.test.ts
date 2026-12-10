import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { FakeZ1 } from "../src/sim/index.js";
import { DEFAULT_DRIVER_OPTIONS, MachineDriver, ReadOnlyError, tcpTransport } from "../src/node/index.js";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function until(fn: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error("timeout");
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function setup(readOnly = false) {
  const fake = new FakeZ1({ tcpPort: 0, playDurationMs: 1500 });
  const { tcpPort } = await fake.start();
  cleanups.push(() => fake.stop());
  const driver = new MachineDriver(
    { ...DEFAULT_DRIVER_OPTIONS, host: "127.0.0.1", port: tcpPort, transport: tcpTransport, readOnly, discoveryPort: undefined },
    { default: "test", internal: "driver" },
  );
  cleanups.push(() => driver.stop());
  driver.start();
  await until(() => driver.connection === "connected" && driver.lastStatus !== undefined);
  return { fake, driver };
}

const ls = async (d: MachineDriver) => (await d.command("ls -s /sd/gcodes", "ui")).join("\n");
const gcode = (bytes: number) => {
  const line = "G1 X10.000 Y10.000 F1000\n";
  return new TextEncoder().encode(line.repeat(Math.ceil(bytes / line.length)).slice(0, bytes));
};

describe("upload", () => {
  it("uploads 100 KB, lists it, skips identical re-upload", async () => {
    const { fake, driver } = await setup();
    const data = gcode(100 * 1024);
    const seen: number[] = [];
    expect(await driver.upload("/sd/gcodes/big test.nc", data, (s) => seen.push(s))).toEqual({ skipped: false });
    expect(seen.at(-1)).toBe(data.length);
    expect(fake.readFile("/sd/gcodes/big test.nc")).toEqual(data);
    expect(await ls(driver)).toMatch(/big test\.nc\s+102400/);
    expect(createHash("md5").update(fake.readFile("/sd/gcodes/big test.nc")!).digest("hex")).toBe(createHash("md5").update(data).digest("hex"));
    expect(await driver.upload("/sd/gcodes/big test.nc", data)).toEqual({ skipped: true });
    // polling resumed
    const before = driver.lastStatus;
    await until(() => driver.lastStatus !== before);
  });

  it("resends a corrupted block", async () => {
    const { fake, driver } = await setup();
    fake.corruptNextUploadBlock();
    const data = gcode(30000);
    expect(await driver.upload("/sd/gcodes/retry.nc", data)).toEqual({ skipped: false });
    expect(fake.uploadRetries).toBe(1);
    expect(fake.readFile("/sd/gcodes/retry.nc")).toEqual(data);
  });

  it("is refused in read-only mode and while a job runs; rejects concurrent uploads", async () => {
    const ro = await setup(true);
    await expect(ro.driver.upload("/sd/gcodes/x.nc", gcode(10))).rejects.toBeInstanceOf(ReadOnlyError);
    const { fake, driver } = await setup();
    const p1 = driver.upload("/sd/gcodes/a.nc", gcode(50000));
    await expect(driver.upload("/sd/gcodes/b.nc", gcode(10))).rejects.toThrow(/already in progress/);
    await p1;
    fake.setState("Run");
    await expect(driver.upload("/sd/gcodes/c.nc", gcode(10))).rejects.toThrow(/busy/i);
  });
});

describe("play", () => {
  it("requires homed, then runs, reports progress, suspends, resumes, aborts", async () => {
    const { fake, driver } = await setup();
    await driver.upload("/sd/gcodes/job.nc", gcode(20000));
    await driver.play("/sd/gcodes/job.nc");
    await new Promise((r) => setTimeout(r, 400));
    expect(driver.lastStatus?.state).toBe("Idle"); // not homed: ignored
    await driver.home("test");
    await until(() => driver.lastStatus?.state === "Idle" && driver.lastStatus.mpos.x === -1);
    await driver.play("/sd/gcodes/job.nc");
    await until(() => driver.lastStatus?.state === "Run" && (driver.lastStatus.progress?.lines ?? 0) > 0);
    await driver.pauseJob();
    await until(() => driver.lastStatus?.state === "Pause");
    const frozen = driver.lastStatus?.progress?.lines;
    await new Promise((r) => setTimeout(r, 400));
    expect(driver.lastStatus?.progress?.lines).toBe(frozen);
    await driver.resumeJob();
    await until(() => driver.lastStatus?.state === "Run");
    await driver.abortJob();
    await until(() => driver.lastStatus?.state === "Idle" && driver.lastStatus.progress === undefined);
    // run to completion
    await driver.play("/sd/gcodes/job.nc");
    await until(() => driver.lastStatus?.state === "Run");
    await until(() => driver.lastStatus?.state === "Idle", 4000);
    expect(fake.state).toBe("Idle");
  });

  it("job helpers are blocked read-only", async () => {
    const { driver } = await setup(true);
    await expect(driver.play("/sd/gcodes/x.nc")).rejects.toBeInstanceOf(ReadOnlyError);
    await expect(driver.pauseJob()).rejects.toBeInstanceOf(ReadOnlyError);
    await expect(driver.abortJob()).rejects.toBeInstanceOf(ReadOnlyError);
  });
});
