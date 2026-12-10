import net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { FrameDecoder, FrameType, commandFrame, parseStatus, realtimeFrame, type Frame } from "../src/index.js";
import { FakeZ1 } from "../src/sim/index.js";

const dec = new TextDecoder();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

class Client {
  frames: Frame[] = [];
  closed = false;
  private d = new FrameDecoder();
  constructor(readonly sock: net.Socket) {
    sock.on("data", (c) => this.frames.push(...this.d.push(c)));
    sock.on("close", () => (this.closed = true));
  }
  static async connect(port: number): Promise<Client> {
    const s = net.connect(port, "127.0.0.1");
    await new Promise<void>((r, j) => s.once("connect", () => r()).once("error", j));
    return new Client(s);
  }
  cmd(l: string) {
    this.sock.write(commandFrame(l));
  }
  rt(b: number | string) {
    this.sock.write(realtimeFrame(typeof b === "string" ? b.charCodeAt(0) : b));
  }
  async waitFor(type: number, ms = 3000): Promise<string> {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const i = this.frames.findIndex((f) => f.type === type);
      if (i >= 0) return dec.decode(this.frames.splice(i, 1)[0]!.payload);
      await sleep(10);
    }
    throw new Error(`timeout waiting for 0x${type.toString(16)}`);
  }
  async status() {
    this.frames = this.frames.filter((f) => f.type !== FrameType.Status);
    this.rt("?");
    return parseStatus(await this.waitFor(FrameType.Status))!;
  }
  async until(pred: (s: NonNullable<ReturnType<typeof parseStatus>>) => boolean, ms = 5000) {
    const end = Date.now() + ms;
    for (;;) {
      const s = await this.status();
      if (pred(s)) return s;
      if (Date.now() > end) throw new Error("until timeout " + JSON.stringify(s.raw));
      await sleep(30);
    }
  }
}

let sim: FakeZ1 | undefined;
const clients: Client[] = [];
async function setup(opts: ConstructorParameters<typeof FakeZ1>[0] = {}) {
  sim = new FakeZ1({ tcpPort: 0, speedMmPerSec: 200, ...opts });
  const { tcpPort } = await sim.start();
  const c = await Client.connect(tcpPort);
  clients.push(c);
  return { sim, c, tcpPort };
}
afterEach(async () => {
  for (const c of clients.splice(0)) c.sock.destroy();
  await sim?.stop();
  sim = undefined;
});

describe("FakeZ1", () => {
  it("answers status query in the real format", async () => {
    const { c } = await setup();
    c.rt("?");
    const raw = await c.waitFor(FrameType.Status);
    expect(raw).toMatch(/^<Idle\|MPos:-?\d+\.\d{4},.*\|WPos:.*\|F:.*\|S:.*\|T:.*\|L:0, 0, 0, 0\.0,100\.0\|C:3,1,0,1\|E:.*>\n$/);
    const s = parseStatus(raw)!;
    expect(s.state).toBe("Idle");
  });

  it("replies to version/model/sn/ftype/diagnose/ls", async () => {
    const { c } = await setup();
    c.cmd("version");
    expect(await c.waitFor(FrameType.Text)).toBe("version = 1.0.12.0.1.8\n");
    c.cmd("model");
    expect(await c.waitFor(FrameType.Text)).toMatch(/^model = Z1, 3, 1, 0, /);
    c.cmd("sn-get");
    expect(await c.waitFor(FrameType.Text)).toMatch(/^sn = Z1/);
    c.cmd("ftype");
    expect(await c.waitFor(FrameType.Text)).toBe("ftype = nc\r\n");
    c.cmd("M821");
    await c.waitFor(FrameType.Text);
    c.cmd("diagnose");
    expect(await c.waitFor(FrameType.Diagnose)).toContain("|G:1,");
    c.cmd("ls -s /sd/gcodes");
    expect(await c.waitFor(FrameType.LoadInfo)).toContain("TopClamp.nc  214495 20260602104532\r\n");
    expect(await c.waitFor(FrameType.LoadFinish)).toBe("Load directory finished.\r\n");
    c.cmd("bogus 1");
    expect(await c.waitFor(FrameType.Text)).toBe("error:Unsupported command - bogus 1\n");
  });

  it("$H homes", async () => {
    const { c, sim } = await setup();
    expect(sim.homed).toBe(false);
    c.cmd("$H");
    const s = await c.until((s) => s.state === "Home");
    expect(s.state).toBe("Home");
    expect(await c.waitFor(FrameType.Text)).toBe("ok\n");
    const done = await c.status();
    expect(done.state).toBe("Idle");
    expect(done.mpos.x).toBeCloseTo(-1);
    expect(done.mpos.z).toBeCloseTo(-1);
    expect(sim.homed).toBe(true);
  });

  it("step jog moves position with no ok; G10 L20 sets WPos", async () => {
    const { c } = await setup();
    c.cmd("$H");
    await c.waitFor(FrameType.Text);
    c.cmd("$J X-10 Y-5 F1000");
    const s = await c.until((s) => s.state === "Idle" && s.mpos.x < -10);
    expect(s.mpos.x).toBeCloseTo(-11);
    expect(s.mpos.y).toBeCloseTo(-6);
    expect(c.frames.filter((f) => f.type === FrameType.Text)).toHaveLength(0);
    c.cmd("G10 L20 P0 X0 Y0 Z0");
    expect(await c.waitFor(FrameType.Text)).toBe("ok\n");
    const w = await c.status();
    expect(w.wpos.x).toBeCloseTo(0);
    expect(w.mpos.x).toBeCloseTo(-11);
  });

  it("continuous jog runs until 0x19", async () => {
    const { c } = await setup({ speedMmPerSec: 100 });
    c.cmd("$H");
    await c.waitFor(FrameType.Text);
    c.cmd("$J -c X-1 F1000");
    await sleep(150);
    c.rt(0x1a);
    const mid = await c.status();
    expect(mid.state).toBe("Run");
    expect(mid.mpos.x).toBeLessThan(-5);
    c.rt(0x19);
    await sleep(60);
    const a = await c.status();
    await sleep(100);
    const b = await c.status();
    expect(a.state).toBe("Idle");
    expect(b.mpos.x).toBeCloseTo(a.mpos.x);
  });

  it("continuous jog stops without keepalive", async () => {
    const { c } = await setup({ speedMmPerSec: 20 });
    c.cmd("$J -c Y-1 F500");
    await c.until((s) => s.state === "Idle", 3000);
  });

  it("alarms when moving past limits, $X clears", async () => {
    const { c } = await setup();
    c.cmd("$J X500");
    await c.waitFor(FrameType.Text); // ALARM:10
    const s = await c.status();
    expect(s.state).toBe("Alarm");
    expect(s.haltReason).toBe(10);
    c.cmd("$X");
    expect(await c.waitFor(FrameType.Text)).toBe("ok\n");
    expect((await c.status()).state).toBe("Idle");
  });

  it("G90/G53 moves", async () => {
    const { c } = await setup();
    c.cmd("G53 G0 X-50 Y-60 Z-5");
    expect(await c.waitFor(FrameType.Text)).toBe("ok\n");
    const s = await c.until((s) => s.state === "Idle");
    expect(s.mpos.x).toBeCloseTo(-50);
    expect(s.mpos.z).toBeCloseTo(-5);
  });

  it("rejects a second client with a Busy frame", async () => {
    const { tcpPort } = await setup();
    const c2 = await Client.connect(tcpPort);
    clients.push(c2);
    await c2.waitFor(FrameType.Busy);
    await sleep(50);
    expect(c2.closed).toBe(true);
  });

  it("goSilent ignores requests then recovers", async () => {
    const { c, sim } = await setup();
    sim.goSilent(300);
    c.rt("?");
    await sleep(150);
    expect(c.frames).toHaveLength(0);
    await sleep(250);
    expect((await c.status()).state).toBe("Idle");
  });

  it("dropClients closes sockets", async () => {
    const { c, sim } = await setup();
    await c.status();
    sim.dropClients();
    await sleep(50);
    expect(c.closed).toBe(true);
  });
});
