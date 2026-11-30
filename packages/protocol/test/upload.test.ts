import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { FrameDecoder, FrameType, UploadSession, cancelFrame, encodeFrame, type Frame } from "../src/index.js";

const md5 = (b: Uint8Array) => createHash("md5").update(b).digest("hex");
const dec = new TextDecoder();
const decode = (bytes: Uint8Array[]): Frame[] => {
  const d = new FrameDecoder();
  return bytes.flatMap((b) => d.push(b));
};
const u32 = (n: number) => Uint8Array.of((n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255);
const mk = (len = 20000, packetSize?: number) => {
  const data = Uint8Array.from({ length: len }, (_, i) => i % 251);
  return { data, s: new UploadSession({ remotePath: "/sd/gcodes/my file.nc", data, md5: md5(data), ...(packetSize ? { packetSize } : {}) }) };
};

describe("UploadSession", () => {
  it("start sends B0 with escaped path then B1 md5", () => {
    const { data, s } = mk();
    const [b0, b1] = decode(s.start());
    expect(b0!.type).toBe(FrameType.FileStart);
    expect(dec.decode(b0!.payload)).toBe("upload /sd/gcodes/my\x01file.nc\n");
    expect(b1!.type).toBe(FrameType.FileMd5);
    expect(dec.decode(b1!.payload)).toBe(md5(data));
  });

  it("runs the full flow", () => {
    const { data, s } = mk(20000);
    s.start();
    const view = decode(s.onFrame({ type: FrameType.FileView, payload: new Uint8Array() }).send)[0]!;
    expect([...view.payload]).toEqual([0, 0, 0, 3, 0x20, 0x00]);
    const got: number[] = [];
    for (let seq = 1; seq <= 3; seq++) {
      const r = s.onFrame({ type: FrameType.FileData, payload: u32(seq) });
      const f = decode(r.send)[0]!;
      expect(f.type).toBe(FrameType.FileData);
      expect([...f.payload.subarray(0, 4)]).toEqual([...u32(seq)]);
      got.push(...f.payload.subarray(4));
      expect(r.progress).toEqual({ sent: Math.min(20000, seq * 8192), total: 20000 });
    }
    expect(Uint8Array.from(got)).toEqual(data);
    expect(s.onFrame({ type: FrameType.FileEnd, payload: new Uint8Array() }).done).toEqual({ ok: true, skipped: false });
  });

  it("resends last frame on B6, gives up after repeated retries", () => {
    const { s } = mk();
    s.start();
    s.onFrame({ type: FrameType.FileView, payload: new Uint8Array() });
    const first = s.onFrame({ type: FrameType.FileData, payload: u32(1) }).send[0]!;
    const r = s.onFrame({ type: FrameType.FileRetry, payload: new TextEncoder().encode("Error: File Write error!retry...") });
    expect(r.send[0]).toEqual(first);
    const errors: (string | undefined)[] = [];
    for (let i = 0; i < 5; i++) errors.push(s.onFrame({ type: FrameType.FileRetry, payload: new Uint8Array() }).error);
    expect(errors.some((e) => e !== undefined)).toBe(true);
  });

  it("B1 from machine resends md5", () => {
    const { s } = mk();
    s.start();
    const r = s.onFrame({ type: FrameType.FileMd5, payload: new Uint8Array() });
    expect(decode(r.send)[0]!.type).toBe(FrameType.FileMd5);
  });

  it("B5 ok means skipped; B5 other, 0x91 and 0x85 are errors", () => {
    const t = (s: string) => new TextEncoder().encode(s);
    expect(mk().s.onFrame({ type: FrameType.FileCancel, payload: t("ok") }).done).toEqual({ ok: true, skipped: true });
    expect(mk().s.onFrame({ type: FrameType.FileCancel, payload: t("time out") }).error).toMatch(/time out/);
    expect(mk().s.onFrame({ type: FrameType.Busy, payload: t("busy") }).error).toMatch(/another client/);
    expect(mk().s.onFrame({ type: FrameType.LoadError, payload: t("Error: nope") }).error).toBe("Error: nope");
  });

  it("rejects out-of-range or premature packet requests; empty file is one packet", () => {
    const { s } = mk(10);
    s.start();
    expect(s.onFrame({ type: FrameType.FileData, payload: u32(1) }).error).toMatch(/before the file view/);
    const a = mk(10).s;
    a.onFrame({ type: FrameType.FileView, payload: new Uint8Array() });
    expect(a.onFrame({ type: FrameType.FileData, payload: u32(2) }).error).toMatch(/of 1/);
    expect(mk(0).s.packetCount).toBe(1);
  });

  it("cancelFrame is an empty B5", () => {
    expect(cancelFrame()).toEqual(encodeFrame(FrameType.FileCancel));
  });
});
