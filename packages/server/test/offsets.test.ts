import { afterEach, describe, expect, it } from "vitest";
import { FakeZ1 } from "makera-z1/sim";
import { DEFAULT_DRIVER_OPTIONS, MachineDriver } from "../src/driver.js";
import { tcpTransport } from "makera-z1/node";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function setup(readOnly = false) {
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

describe("offsets and homed state", () => {
  it("readOffsets parses $# and reflects G10 writes", async () => {
    const { fake, driver } = await setup();
    await driver.command("G10 L2 P1 X-12.5 Y-20 Z-30", "ui");
    const o = await driver.readOffsets("ui");
    expect(Object.keys(o.wcs)).toHaveLength(9);
    expect(o.wcs.G54).toEqual({ x: -12.5, y: -20, z: -30, a: 0, b: 0 });
    expect(fake.wcs[0]?.x).toBe(-12.5);
  });

  it("readOffsets is allowed in read-only mode", async () => {
    const { driver } = await setup(true);
    expect((await driver.readOffsets("mcp")).wcs.G54?.x).toBe(0);
  });

  it("reads the last probe result from $#", async () => {
    const { fake, driver } = await setup();
    fake.probeSurfaces = { z: -25 };
    await driver.command("G38.2 Z-40", "ui");
    const o = await driver.readOffsets("ui");
    expect(o.prb?.success).toBe(true);
    expect(o.prb?.z).toBeCloseTo(-25, 1);
  });

  it("infers homed: unknown on connect, false while homing, true after", async () => {
    const { driver } = await setup();
    expect(driver.homed).toBeUndefined();
    await driver.home("ui");
    expect(driver.homed).toBe(false);
    await until(() => driver.homed === true);
    expect(driver.lastStatus?.state).toBe("Idle");
  });
});
