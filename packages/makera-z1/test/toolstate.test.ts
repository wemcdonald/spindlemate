import net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { FrameDecoder, FrameType, commandFrame, parseActiveWcs, parseM498, parseOffsets, parseStatus, realtimeFrame, type Frame } from "../src/index.js";
import { FakeZ1, type FakeZ1Options } from "../src/sim/index.js";

// Firmware behaviours from MakeraZ1Firmware (research/tool-state.md) that the safety rules rely on.

const dec = new TextDecoder();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

class Client {
  frames: Frame[] = [];
  private d = new FrameDecoder();
  constructor(readonly sock: net.Socket) {
    sock.on("data", (c) => this.frames.push(...this.d.push(c)));
  }
  /** Send a line and collect text lines up to `ok` / `error`. */
  async send(l: string, end = /^(ok|error)/i): Promise<string[]> {
    this.frames = this.frames.filter((f) => f.type !== FrameType.Text);
    this.sock.write(commandFrame(l));
    const out: string[] = [];
    const stop = Date.now() + 3000;
    while (Date.now() < stop) {
      while (this.frames.length) {
        const f = this.frames.shift()!;
        if (f.type !== FrameType.Text) continue;
        for (const line of dec.decode(f.payload).split(/\r?\n/).filter(Boolean)) {
          out.push(line);
          if (end.test(line)) return out;
        }
      }
      await sleep(5);
    }
    throw new Error("timeout; got " + JSON.stringify(out));
  }
  async status() {
    this.frames = this.frames.filter((f) => f.type !== FrameType.Status);
    this.sock.write(realtimeFrame(0x3f));
    for (let i = 0; i < 300; i++) {
      const j = this.frames.findIndex((f) => f.type === FrameType.Status);
      if (j >= 0) return parseStatus(dec.decode(this.frames.splice(j, 1)[0]!.payload))!;
      await sleep(5);
    }
    throw new Error("no status");
  }
}

let sim: FakeZ1 | undefined;
const socks: net.Socket[] = [];
async function setup(opts: FakeZ1Options = {}) {
  sim = new FakeZ1({ tcpPort: 0, speedMmPerSec: 400, ...opts });
  const { tcpPort } = await sim.start();
  const s = net.connect(tcpPort, "127.0.0.1");
  await new Promise<void>((r, j) => s.once("connect", () => r()).once("error", j));
  socks.push(s);
  return { sim, c: new Client(s) };
}
afterEach(async () => {
  for (const s of socks.splice(0)) s.destroy();
  await sim?.stop();
  sim = undefined;
});

describe("fake-z1 tool state", () => {
  it("M498 prints TOOL, TLO, TOOLMZ, REFMZ, G54 in the firmware's format", async () => {
    const { sim, c } = await setup({ tool: 2 });
    sim.tlo = 10.569;
    sim.toolMz = -62.431;
    sim.refMz = -73;
    sim.wcs[0] = { x: -95, y: -40, z: -47.275, a: 0, b: 0 };
    const lines = await c.send("M498");
    expect(lines[0]).toBe("EEPRROM Data: TOOL:2");
    expect(parseM498(lines)).toEqual({ tool: 2, tlo: 10.569, toolMz: -62.431, refMz: -73, g54: { x: -95, y: -40, z: -47.275 } });
  });

  it("status T field and $# TL0 carry the TLO; WPos Z includes it", async () => {
    const { sim, c } = await setup({ tool: 1 });
    sim.mpos = { x: -10, y: -10, z: -3 };
    sim.wcs[0] = { x: 0, y: 0, z: -47.275, a: 0, b: 0 };
    sim.tlo = 10.569;
    const s = await c.status();
    expect(s.tool).toMatchObject({ number: 1, tlo: 10.569 });
    expect(s.wpos.z).toBeCloseTo(33.706, 3); // the 2026-11-29 readout
    expect(parseOffsets(await c.send("$#")).tlo).toBeCloseTo(10.569, 3);
  });

  it("G10 L2 with Z re-bases REFMZ and clears TLO: readout jumps by the old TLO (incident 2)", async () => {
    const { sim, c } = await setup({ tool: 1 });
    sim.mpos = { x: -10, y: -10, z: -3 };
    sim.wcs[0] = { x: 0, y: 0, z: -47.275, a: 0, b: 0 };
    sim.tlo = 10.569;
    sim.toolMz = -62.431;
    sim.refMz = -73;
    const before = (await c.status()).wpos.z;
    await c.send("G10 L2 P0 Z-47.275"); // "same" offset
    const after = (await c.status()).wpos.z;
    expect(after - before).toBeCloseTo(10.569, 3);
    expect(sim.tlo).toBe(0);
    expect(sim.refMz).toBe(-62.431);
  });

  it("G10 L20 P0 Z keeps the readout exact (TLO cleared first, REFMZ re-based)", async () => {
    const { sim, c } = await setup({ tool: 1 });
    sim.mpos = { x: -10, y: -10, z: -3 };
    sim.tlo = 10.569;
    sim.toolMz = -62.431;
    await c.send("G10 L20 P0 Z5");
    expect((await c.status()).wpos.z).toBeCloseTo(5, 4);
    expect(sim.tlo).toBe(0);
    expect(sim.refMz).toBe(-62.431);
  });

  it("G10 L20 Pn for a non-active WCS is cumulative (incident 5)", async () => {
    const { sim, c } = await setup();
    sim.mpos = { x: -10, y: -10, z: -10 };
    sim.wcs[0] = { x: 0, y: 0, z: -40, a: 0, b: 0 }; // G54 active: work Z = 30
    await c.send("G10 L20 P2 Z0");
    expect(sim.wcs[1]!.z).toBeCloseTo(30, 4); // a correct store would be -10
    await c.send("G10 L20 P2 Z0");
    expect(sim.wcs[1]!.z).toBeCloseTo(60, 4); // and it keeps adding
    await c.send("G55");
    await c.send("G10 L20 P0 Z0");
    expect(sim.wcs[1]!.z).toBeCloseTo(-10, 4); // select first, then P0: correct
  });

  it("M6 Tn when Tn is already in does nothing (incident 9); a real change waits in Tool, then measures", async () => {
    const { sim, c } = await setup({ tool: 1, toolLengths: { 1: -62, 2: -63.5 } });
    sim.refMz = -62;
    await c.send("M6 T1");
    expect((await c.status()).state).toBe("Idle");
    expect(sim.toolMz).toBe(0); // never measured
    const l = await c.send("M6 T2");
    expect(l).toContain("Please change the tool to: T2");
    const s = await c.status();
    expect(s.state).toBe("Tool");
    expect(s.tool?.number).toBe(-1);
    await c.send("M490.2");
    expect(sim.tool).toBe(2);
    expect(sim.toolMz).toBe(-63.5);
    expect(sim.tlo).toBeCloseTo(-1.5, 6);
    expect((await c.status()).state).toBe("Idle");
  });

  it("M493.2 relabels without measuring; M491 measures (only when homed)", async () => {
    const { sim, c } = await setup({ tool: 2, toolLengths: { 9999: -70 } });
    sim.refMz = -60;
    await c.send("M493.2 T9999");
    expect(sim.tool).toBe(9999);
    expect(sim.tlo).toBe(0); // still the previous tool's (unmeasured) state
    await c.send("M491");
    expect(sim.toolMz).toBe(0); // not homed: firmware skips the calibration scripts
    sim.homed = true;
    await c.send("M491");
    expect(sim.toolMz).toBe(-70);
    expect(sim.tlo).toBeCloseTo(-10, 6);
  });

  it("M492.3 passes silently, or prints 'Probe dead or not set' and halts with alarm 12", async () => {
    const { sim, c } = await setup({ tool: 9999 });
    expect(await c.send("M492.3")).toEqual(["ok"]);
    sim.probeAlive = false;
    const l = await c.send("M492.3");
    expect(l[0]).toMatch(/Probe dead or not set/);
    const s = await c.status();
    expect(s.state).toBe("Alarm");
    expect(s.haltReason).toBe(12);
  });

  it("M491 with a probe tool runs the signal check too", async () => {
    const { sim, c } = await setup({ tool: 9999, probeAlive: false });
    sim.homed = true;
    const l = await c.send("M491");
    expect(l.join("|")).toMatch(/Probe dead or not set/);
    expect((await c.status()).haltReason).toBe(12);
  });

  it("$G reports the active WCS", async () => {
    const { c } = await setup();
    expect(parseActiveWcs(await c.send("$G"))).toBe("G54");
    await c.send("G56");
    expect(parseActiveWcs(await c.send("$G"))).toBe("G56");
  });
});
