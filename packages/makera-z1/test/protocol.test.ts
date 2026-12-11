import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  FrameDecoder,
  FrameType,
  alarmInfo,
  commandFrame,
  crc16Xmodem,
  encodeFrame,
  escapePath,
  isReadOnlyCommand,
  parseDiagnose,
  parseDiscovery,
  parseFileList,
  parseKeyValue,
  parseStatus,
  realtimeFrame,
} from "../src/index.js";

const fixture = new Uint8Array(readFileSync(new URL("./fixtures/fw1.0.12-session.bin", import.meta.url)));
const td = new TextDecoder();

describe("frame codec", () => {
  it("validates the known test vector", () => {
    const vec = Uint8Array.from([0x86, 0x68, 0x00, 0x03, 0x71, 0x3b, 0xe5, 0x55, 0xaa]);
    const frames = new FrameDecoder().push(vec);
    expect(frames).toHaveLength(1);
    expect(frames[0]?.type).toBe(0x71);
    expect(frames[0]?.payload.length).toBe(0);
    expect(encodeFrame(0x71)).toEqual(vec);
  });

  it("crc matches xmodem check value", () => {
    expect(crc16Xmodem(new TextEncoder().encode("123456789"))).toBe(0x31c3);
  });

  it("decodes a real Z1 session capture with no errors", () => {
    const d = new FrameDecoder();
    const frames = d.push(fixture);
    expect(d.stats.crcErrors).toBe(0);
    const types = frames.map((f) => f.type);
    expect(types.filter((t) => t === FrameType.Status).length).toBe(4);
    expect(types).toContain(FrameType.Diagnose);
    expect(types).toContain(FrameType.LoadInfo);
    expect(types).toContain(FrameType.LoadFinish);
  });

  it("is chunking-invariant", () => {
    const whole = new FrameDecoder().push(fixture).map((f) => [f.type, td.decode(f.payload)]);
    for (let seed = 1; seed < 30; seed++) {
      const d = new FrameDecoder();
      const got: [number, string][] = [];
      let i = 0;
      let r = seed;
      while (i < fixture.length) {
        r = (r * 1103515245 + 12345) & 0x7fffffff;
        const n = 1 + (r % 40);
        for (const f of d.push(fixture.slice(i, i + n))) got.push([f.type, td.decode(f.payload)]);
        i += n;
      }
      expect(got).toEqual(whole);
    }
  });

  it("resyncs after garbage and a corrupt frame", () => {
    const good = commandFrame("version");
    const bad = commandFrame("model");
    bad[6] = (bad[6] as number) ^ 0xff;
    const stream = new Uint8Array([0x01, 0x86, 0x02, ...bad, 0x86, ...good]);
    const d = new FrameDecoder();
    const frames = d.push(stream);
    expect(frames.map((f) => td.decode(f.payload))).toEqual(["version"]);
    expect(d.stats.crcErrors).toBeGreaterThan(0);
  });

  it("encodes realtime bytes", () => {
    const f = new FrameDecoder().push(realtimeFrame(0x3f));
    expect(f[0]?.type).toBe(FrameType.Realtime);
    expect(Array.from(f[0]?.payload ?? [])).toEqual([0x3f]);
  });
});

describe("parsers (real fw 1.0.12 payloads)", () => {
  const frames = new FrameDecoder().push(fixture);
  const text = (t: number) => frames.filter((f) => f.type === t).map((f) => td.decode(f.payload));

  it("parses status", () => {
    const s = parseStatus(text(FrameType.Status)[0] ?? "");
    expect(s?.state).toBe("Tool");
    expect(s?.mpos).toEqual({ x: -9.83, y: -13.39, z: -3, a: 447.47, b: 0 });
    expect(s?.wpos.x).toBeCloseTo(157.9912);
    expect(s?.feed).toEqual({ current: 0, target: 2000, overridePct: 100 });
    expect(s?.spindle?.target).toBe(12000);
    expect(s?.tool).toEqual({ number: 1, tlo: 10.569, extra: [2] });
    expect(s?.progress).toMatchObject({ lines: 22706, percent: 74, elapsedSec: 13804 });
    expect(s?.config).toEqual({ model: 3, func: 1, inch: false, absolute: true });
    expect(s?.raw["L"]).toBe("0, 0, 0, 0.0,100.0");
    expect(s?.laser).toEqual({ mode: false, on: false, testing: false, power: 0, scale: 100 });
    expect(parseStatus("<Idle|MPos:0,0,0|L:1, 1, 0, 30.0,100.0>")?.laser).toEqual({ mode: true, on: true, testing: false, power: 30, scale: 100 });
    expect(s?.haltReason).toBeUndefined();
  });

  it("parses identity replies", () => {
    const kv = text(FrameType.Text).map(parseKeyValue);
    expect(kv).toContainEqual({ key: "version", value: "1.0.12.0.1.8" });
    expect(kv).toContainEqual({ key: "sn", value: "Z1012601H012189" });
    expect(kv).toContainEqual({ key: "ftype", value: "nc" });
  });

  it("parses diagnose", () => {
    const d = parseDiagnose(text(FrameType.Diagnose)[0] ?? "");
    expect(d?.rssi).toBe(-73);
    expect(d?.eStop).toBe(false);
    expect(d?.fields["S"]).toEqual([0, 12000, 0, 0, 40, 28]);
  });

  it("parses file list", () => {
    const list = parseFileList(text(FrameType.LoadInfo).join(""));
    expect(list).toContainEqual({ name: "Examples", isDir: true, size: 0, modified: "20260516120042" });
    expect(list).toContainEqual({ name: "TopClamp.nc", isDir: false, size: 214495, modified: "20260602104532" });
    expect(list).toHaveLength(8);
  });
});

describe("misc", () => {
  it("parses discovery (4 and 5 field)", () => {
    expect(parseDiscovery("Makera_Z1_012189,10.0.10.83,2222,0,Tool")).toEqual({
      name: "Makera_Z1_012189",
      ip: "10.0.10.83",
      port: 2222,
      busy: false,
      state: "Tool",
    });
    expect(parseDiscovery("M,1.2.3.4,2222,1")?.busy).toBe(true);
    expect(parseDiscovery("garbage")).toBeUndefined();
  });

  it("escapes paths", () => {
    expect(escapePath("/sd/gcodes/a b?.nc")).toBe("/sd/gcodes/a\x01b\x02.nc");
  });

  it("alarm table", () => {
    expect(alarmInfo(10).recovery).toBe("unlock");
    expect(alarmInfo(25).recovery).toBe("reset");
    expect(alarmInfo(999).meaning).toMatch(/Unknown/);
  });

  it("read-only allowlist", () => {
    for (const ok of ["version", "model", "sn-get", "diagnose", "ls -s /sd/gcodes", "progress"]) expect(isReadOnlyCommand(ok)).toBe(true);
    for (const bad of ["G0 X1", "$H", "$J X1", "play /sd/gcodes/a.nc", "time 123", "abort", "M821", "config-set sd a b", "rm x", "ls; rm x"])
      expect(isReadOnlyCommand(bad)).toBe(false);
  });
});
