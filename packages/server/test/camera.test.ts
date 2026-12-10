import { existsSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { FakeCamera, TEST_JPEG } from "makera-z1/sim";
import { CameraBroker, ncSocketFactory, Z1CameraSource, type CameraClient, type CameraSource } from "../src/camera.js";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function until(fn: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error("timeout");
    await new Promise((r) => setTimeout(r, 15));
  }
}

class MockClient implements CameraClient {
  readyState = 1;
  bufferedAmount = 0;
  frames: Buffer[] = [];
  texts: string[] = [];
  send(data: Buffer | string): void {
    if (typeof data === "string") this.texts.push(data);
    else this.frames.push(data);
  }
}

class MockSource implements CameraSource {
  starts = 0;
  stops = 0;
  onFrame: ((b: Buffer) => void) | undefined;
  onClose: ((r: string) => void) | undefined;
  start(onFrame: (b: Buffer) => void, onClose: (r: string) => void): void {
    this.starts++;
    this.onFrame = onFrame;
    this.onClose = onClose;
  }
  stop(): void {
    this.stops++;
  }
}

const OPTS = { idleMs: 80, maxBuffered: 1024 * 1024, retryMs: 50 };

describe("CameraBroker", () => {
  it("connects lazily on first viewer and disconnects idleMs after the last leaves", async () => {
    const src = new MockSource();
    const broker = new CameraBroker(src, OPTS);
    expect(src.starts).toBe(0);
    const a = new MockClient();
    const b = new MockClient();
    const offA = broker.subscribe(a);
    const offB = broker.subscribe(b);
    expect(src.starts).toBe(1); // one upstream for two viewers
    offA();
    await new Promise((r) => setTimeout(r, 150));
    expect(src.stops).toBe(0); // b still watching
    offB();
    expect(src.stops).toBe(0); // grace period
    await new Promise((r) => setTimeout(r, 150));
    expect(src.stops).toBe(1);
    expect(broker.upstreamActive).toBe(false);
  });

  it("a viewer returning within the grace period keeps the same upstream", async () => {
    const src = new MockSource();
    const broker = new CameraBroker(src, OPTS);
    broker.subscribe(new MockClient())();
    await new Promise((r) => setTimeout(r, 30));
    broker.subscribe(new MockClient());
    await new Promise((r) => setTimeout(r, 150));
    expect(src.starts).toBe(1);
    expect(src.stops).toBe(0);
    broker.close();
  });

  it("fans frames out to every client", () => {
    const src = new MockSource();
    const broker = new CameraBroker(src, OPTS);
    const a = new MockClient();
    const b = new MockClient();
    broker.subscribe(a);
    broker.subscribe(b);
    src.onFrame?.(Buffer.from([1]));
    src.onFrame?.(Buffer.from([2]));
    expect(a.frames.map((f) => f[0])).toEqual([1, 2]);
    expect(b.frames.map((f) => f[0])).toEqual([1, 2]);
    expect(broker.status.state).toBe("live");
    expect(JSON.parse(a.texts[a.texts.length - 1] ?? "{}")).toMatchObject({ state: "live" });
    broker.close();
  });

  it("drops frames for a slow client without affecting others", () => {
    const src = new MockSource();
    const broker = new CameraBroker(src, OPTS);
    const fast = new MockClient();
    const slow = new MockClient();
    slow.bufferedAmount = 2 * 1024 * 1024;
    broker.subscribe(fast);
    broker.subscribe(slow);
    src.onFrame?.(Buffer.from([1]));
    expect(fast.frames).toHaveLength(1);
    expect(slow.frames).toHaveLength(0);
    expect(broker.dropped).toBe(1);
    slow.bufferedAmount = 0; // caught up
    src.onFrame?.(Buffer.from([2]));
    expect(slow.frames).toHaveLength(1);
    broker.close();
  });

  it("reconnects the upstream after it drops while viewers remain", async () => {
    const src = new MockSource();
    const broker = new CameraBroker(src, OPTS);
    const c = new MockClient();
    broker.subscribe(c);
    src.onClose?.("boom");
    expect(broker.status).toMatchObject({ state: "error", message: "boom" });
    await until(() => src.starts === 2);
    broker.close();
  });
});

describe("Z1CameraSource vs FakeCamera", () => {
  async function fake() {
    const cam = new FakeCamera({ port: 0, fps: 50 });
    const { port } = await cam.start();
    cleanups.push(() => cam.stop());
    return { cam, port };
  }

  it("streams JPEG frames through the broker and stops the stream when idle", async () => {
    const { cam, port } = await fake();
    const broker = new CameraBroker(new Z1CameraSource({ host: () => "127.0.0.1", port }), OPTS);
    cleanups.push(() => broker.close());
    expect(cam.connections).toBe(0); // lazy
    const c = new MockClient();
    const off = broker.subscribe(c);
    await until(() => c.frames.length >= 3);
    expect(c.frames[0]?.equals(TEST_JPEG)).toBe(true);
    expect(c.frames[0]?.subarray(0, 2).toString("hex")).toBe("ffd8");
    expect(cam.starts).toBe(1);
    off();
    await until(() => cam.open === 0);
    expect(cam.stops).toBe(1); // stop_stream sent before closing
  });

  it("reports an error state when the host is unknown", async () => {
    const broker = new CameraBroker(new Z1CameraSource({ host: () => undefined }), { ...OPTS, retryMs: 10_000 });
    cleanups.push(() => broker.close());
    const c = new MockClient();
    broker.subscribe(c);
    await until(() => broker.status.state === "error");
    expect(broker.status.message).toMatch(/host unknown/);
  });

  it.skipIf(!existsSync("/usr/bin/nc"))("works through the nc socket factory", async () => {
    const { port } = await fake();
    const broker = new CameraBroker(new Z1CameraSource({ host: () => "127.0.0.1", port, socketFactory: ncSocketFactory }), OPTS);
    cleanups.push(() => broker.close());
    const c = new MockClient();
    broker.subscribe(c);
    await until(() => c.frames.length >= 2);
    expect(c.frames[0]?.equals(TEST_JPEG)).toBe(true);
  });
});

describe("fake camera ws endpoint", () => {
  it("serves nothing before start_stream", async () => {
    const cam = new FakeCamera({ port: 0 });
    const { port } = await cam.start();
    cleanups.push(() => cam.stop());
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws_video`);
    await new Promise((r) => ws.once("open", r));
    cleanups.push(() => ws.close());
    await new Promise((r) => setTimeout(r, 250));
    expect(cam.framesSent).toBe(0);
  });
});
