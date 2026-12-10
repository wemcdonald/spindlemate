import net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { FrameDecoder, FrameType, commandFrame, parseOffsets, parseProbeLine, parseStatus, realtimeFrame, type Frame } from "../src/index.js";
import { FakeZ1, type FakeZ1Options } from "../src/sim/index.js";

const dec = new TextDecoder();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

class Client {
  frames: Frame[] = [];
  private d = new FrameDecoder();
  constructor(readonly sock: net.Socket) {
    sock.on("data", (c) => this.frames.push(...this.d.push(c)));
  }
  cmd(l: string) {
    this.sock.write(commandFrame(l));
  }
  /** text lines (0x90 frames) until a line matching `end` appears */
  async lines(end: RegExp, ms = 4000): Promise<string[]> {
    const out: string[] = [];
    const stop = Date.now() + ms;
    while (Date.now() < stop) {
      while (this.frames.length) {
        const f = this.frames.shift()!;
        if (f.type !== FrameType.Text) continue;
        for (const l of dec.decode(f.payload).split("\n").filter(Boolean)) {
          out.push(l);
          if (end.test(l)) return out;
        }
      }
      await sleep(10);
    }
    throw new Error("timeout; got " + JSON.stringify(out));
  }
  async status() {
    this.frames = this.frames.filter((f) => f.type !== FrameType.Status);
    this.sock.write(realtimeFrame(0x3f));
    for (let i = 0; i < 300; i++) {
      const j = this.frames.findIndex((f) => f.type === FrameType.Status);
      if (j >= 0) return parseStatus(dec.decode(this.frames.splice(j, 1)[0]!.payload))!;
      await sleep(10);
    }
    throw new Error("no status");
  }
  async idle() {
    for (;;) {
      const s = await this.status();
      if (s.state !== "Run" && s.state !== "Home") return s;
      await sleep(20);
    }
  }
}

let sim: FakeZ1 | undefined;
const socks: net.Socket[] = [];
async function setup(opts: FakeZ1Options = {}) {
  sim = new FakeZ1({ tcpPort: 0, speedMmPerSec: 200, ...opts });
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

describe("G38 probing", () => {
  it("G38.2 Z down finds the stock top and prints [PRB:x,y,z:1] on a text frame", async () => {
    const { c } = await setup({ probeSurfaces: { z: -30 } });
    c.cmd("G38.2 Z-50 F100");
    const lines = await c.lines(/^ok$/);
    const prb = parseProbeLine(lines[0]!)!;
    expect(lines[0]).toMatch(/^\[PRB:-10\.000,-10\.000,-30\.0\d\d:1\]$/);
    expect(prb.success).toBe(true);
    expect(prb.z).toBeCloseTo(-30, 1);
    const s = await c.idle();
    expect(s.state).toBe("Idle");
    expect(s.mpos.z).toBeCloseTo(-30, 1);
  });

  it("G38.3 miss reports :0 with no alarm; G38.2 miss raises alarm 3", async () => {
    const { c } = await setup({ probeSurfaces: { z: -80 } });
    c.cmd("G38.3 Z-20");
    const l3 = await c.lines(/^ok$/);
    expect(l3[0]).toBe("[PRB:-10.000,-10.000,-30.000:0]");
    expect((await c.idle()).state).toBe("Idle");
    c.cmd("G38.2 Z-10");
    const l2 = await c.lines(/ALARM/);
    expect(l2).toEqual(["[PRB:-10.000,-10.000,-40.000:0]", "ALARM: Probe fail"]);
    const s = await c.status();
    expect(s.state).toBe("Alarm");
    expect(s.haltReason).toBe(3);
    c.cmd("$X");
    await c.lines(/^ok$/);
    expect((await c.status()).state).toBe("Idle");
  });

  it("probes a side face in X (stock to the left of the probe)", async () => {
    const { c } = await setup({ probeSurfaces: { xMax: -30, z: -5 } });
    c.cmd("G38.2 X-50");
    const l = await c.lines(/^ok$/);
    expect(parseProbeLine(l[0]!)!.x).toBeCloseTo(-30, 1);
  });

  it("G38.4 probes away until contact is lost", async () => {
    const { c } = await setup({ probeSurfaces: { z: -5 } });
    c.cmd("G38.4 Z20");
    const l = await c.lines(/^ok$/);
    const p = parseProbeLine(l[0]!)!;
    expect(p.success).toBe(true);
    expect(p.z).toBeCloseTo(-5, 1);
  });

  it("alarm 3 when the probe is already triggered before a G38.2 move", async () => {
    const { c } = await setup({ probeSurfaces: { z: -5 } });
    c.cmd("G38.2 Z-5");
    const l = await c.lines(/triggered before move/);
    expect(l[0]).toMatch(/^Error:ZProbe triggered before move/);
    expect((await c.status()).haltReason).toBe(3);
  });

  it("rejects a probe with no axis", async () => {
    const { c } = await setup({ probeSurfaces: { z: -30 } });
    c.cmd("G38.2 F100");
    expect((await c.lines(/error/))[0]).toMatch(/at least one of X Y or Z/);
  });
});

describe("$# and G10", () => {
  it("prints the real $# layout and parses back", async () => {
    const { c } = await setup({ probeSurfaces: { z: -30 } });
    c.cmd("G38.2 Z-50");
    await c.lines(/^ok$/);
    c.cmd("$#");
    const lines = await c.lines(/^ok$/);
    expect(lines.slice(0, 9).map((l) => l.slice(0, 5))).toEqual(["[G54:", "[G55:", "[G56:", "[G57:", "[G58:", "[G59:", "[G59.", "[G59.", "[G59."]);
    expect(lines[0]).toMatch(/^\[G54:0\.0000,0\.0000,0\.0000,0\.0000,0\.0000\]$/);
    expect(lines).toContain("[G28:0.0000,0.0000,0.0000]");
    expect(lines).toContain("[TL0:0.0000]");
    expect(lines.some((l) => /^\[PRB:-10\.0000,-10\.0000,-30\.0\d\d\d:1\]$/.test(l))).toBe(true);
    const o = parseOffsets(lines);
    expect(Object.keys(o.wcs)).toHaveLength(9);
    expect(o.prb?.success).toBe(true);
  });

  it("G10 L2 sets an offset directly, L20 makes the current position the given work value", async () => {
    const { c } = await setup();
    c.cmd("G10 L2 P2 X1 Y2 Z3");
    await c.lines(/^ok$/);
    c.cmd("G10 L20 P1 Z0"); // machine z is -10, so G54 z offset becomes -10
    await c.lines(/^ok$/);
    c.cmd("$#");
    const o = parseOffsets(await c.lines(/^ok$/));
    expect(o.wcs.G55).toEqual({ x: 1, y: 2, z: 3, a: 0, b: 0 });
    expect(o.wcs.G54?.z).toBe(-10);
    expect((await c.status()).wpos.z).toBeCloseTo(0);
    c.cmd("G55");
    await c.lines(/^ok$/);
    expect((await c.status()).wpos.x).toBeCloseTo(-11); // mpos -10 - offset 1
  });
});

describe("M400 and mixed modal lines", () => {
  it("M400 replies ok only after the move finished", async () => {
    const { c } = await setup({ speedMmPerSec: 100 });
    c.cmd("G53 G0 X-60");
    await c.lines(/^ok$/);
    c.cmd("M400");
    const early = await c.status();
    expect(early.state).toBe("Run");
    await c.lines(/^ok$/);
    expect((await c.status()).state).toBe("Idle");
    c.cmd("M400");
    await c.lines(/^ok$/); // idle: immediate
  });

  it("applies modal words then moves", async () => {
    const { c } = await setup();
    c.cmd("G91 G0 Z-5");
    await c.lines(/^ok$/);
    expect((await c.idle()).mpos.z).toBeCloseTo(-15);
    c.cmd("G90 G0 X-20");
    await c.lines(/^ok$/);
    expect((await c.idle()).mpos.x).toBeCloseTo(-20);
    c.cmd("G53 G0 Z-1");
    await c.lines(/^ok$/);
    expect((await c.idle()).mpos.z).toBeCloseTo(-1);
    c.cmd("G21 G91 G1 Z-2 F300");
    await c.lines(/^ok$/);
    const s = await c.idle();
    expect(s.mpos.z).toBeCloseTo(-3);
    expect(s.feed?.target).toBe(300);
    expect(s.config?.absolute).toBe(false);
    c.cmd("G90");
    await c.lines(/^ok$/);
    expect((await c.status()).config?.absolute).toBe(true);
  });

  it("G53 is one line only", async () => {
    const { c } = await setup();
    c.cmd("G10 L2 P1 X100"); // work x = machine x - 100
    await c.lines(/^ok$/);
    c.cmd("G53 G0 X-40");
    await c.lines(/^ok$/);
    await c.idle();
    c.cmd("G0 X-5"); // work coordinates: machine x = -5 + 100
    await c.lines(/ALARM|ok/); // out of the X limit (<= 0), raises alarm 10
    expect((await c.status()).haltReason).toBe(10);
  });

  it("$X clears an alarm", async () => {
    const { c } = await setup();
    c.cmd("G53 G0 X-500");
    await c.lines(/ALARM/);
    expect((await c.status()).state).toBe("Alarm");
    c.cmd("$X");
    await c.lines(/^ok$/);
    expect((await c.status()).state).toBe("Idle");
  });
});
