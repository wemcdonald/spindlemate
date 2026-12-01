import { describe, expect, it } from "vitest";
import {
  EMPTY_ROTARY_STATE,
  configNumber,
  decodeFuncSetting,
  isReadOnlyCommand,
  isRotarySetup,
  parseConfigGet,
  parseStatus,
  resolveRotary,
  rotaryGeometry,
  type RotaryInputs,
  type RotaryState,
} from "../src/index.js";

describe("rotary: firmware parsing", () => {
  it("FuncSetting bits from the status C: field (Will's Z1 reports C:3,1,0,1)", () => {
    const s = parseStatus("<Idle|MPos:-10.0000,-10.0000,-10.0000,0.0000,0.0000|WPos:0,0,0,0,0|C:3,1,0,1>");
    expect(s?.config).toEqual({ model: 3, func: 1, inch: false, absolute: true });
    expect(decodeFuncSetting(s?.config?.func)).toEqual({ aHome: true, cHome: false, atc: false, ce1: false });
    expect(decodeFuncSetting(4)).toEqual({ aHome: false, cHome: false, atc: true, ce1: false });
    expect(decodeFuncSetting(undefined)).toBeUndefined();
    expect(decodeFuncSetting(-1)).toBeUndefined();
  });

  it("config-get replies (Configurator.cpp:30-60)", () => {
    expect(parseConfigGet(["sd: coordinate.rotation_offset_y is set to 85.5"])).toEqual({ source: "sd", key: "coordinate.rotation_offset_y", value: "85.5" });
    expect(parseConfigGet(["cached: coordinate.anchor1_x is set to -192.4\r"])).toEqual({ source: "cached", key: "coordinate.anchor1_x", value: "-192.4" });
    expect(parseConfigGet(["sd: coordinate.nope is not in config"])).toEqual({ source: "sd", key: "coordinate.nope", value: undefined });
    expect(parseConfigGet(["ok"])).toBeUndefined();
    expect(configNumber("12.0")).toBe(12);
    expect(configNumber("-192.4 # comment")).toBe(-192.4);
    expect(configNumber("true")).toBeUndefined();
    expect(configNumber(undefined)).toBeUndefined();
  });

  it("config-get is a read-only command; config-set is not", () => {
    expect(isReadOnlyCommand("config-get sd coordinate.rotation_offset_y")).toBe(true);
    expect(isReadOnlyCommand("config-set sd coordinate.rotation_offset_y 1")).toBe(false);
  });

  it("geometry from the configZ1.default keys", () => {
    const g = rotaryGeometry({
      "coordinate.anchor1_x": -192.4,
      "coordinate.anchor1_y": -194.3,
      "coordinate.rotation_offset_x": 12,
      "coordinate.rotation_offset_y": 85.5,
      "coordinate.rotation_offset_z": 23,
    });
    expect(g.headX).toBeCloseTo(-180.4, 6);
    expect(g.axisY).toBeCloseTo(-108.8, 6);
    expect(g.probeAboveAxis).toBe(23);
    expect(rotaryGeometry({ "coordinate.anchor1_y": -194.3 })).toEqual({ headX: undefined, axisY: undefined, probeAboveAxis: undefined });
  });
});

const fw: RotaryState = { ...EMPTY_ROTARY_STATE, capable: true, funcSetting: 1, headX: -180.4, axisY: -108.8, config: {} };
const defaults = { headX: -180, axisY: -108, axisZ: -56 };
const base: RotaryInputs = { firmware: fw, setup: undefined, wcsOffsets: {}, fileHasA: false, manual: undefined, defaults };

describe("rotary: resolveRotary", () => {
  it("setups: fixture names and cylinder stock on A", () => {
    expect(isRotarySetup({ fixtureId: "rotary", stock: undefined })).toBe(true);
    expect(isRotarySetup({ fixtureId: "rotary-chuck", stock: undefined })).toBe(true);
    expect(isRotarySetup({ fixtureId: "vise", stock: undefined })).toBe(false);
    expect(isRotarySetup({ fixtureId: undefined, stock: { kind: "cylinder", axis: "a", diameter: 30, length: 50, origin: { x: 0, y: 0, z: 0 } } })).toBe(true);
    expect(isRotarySetup({ fixtureId: undefined, stock: { kind: "cylinder", axis: "x", diameter: 30, length: 50, origin: { x: 0, y: 0, z: 0 } } })).toBe(false);
    expect(isRotarySetup(undefined)).toBe(false);
  });

  it("firmware capability alone doesn't turn it on (the firmware can't tell it's mounted)", () => {
    const r = resolveRotary(base);
    expect(r.on).toBe(false);
    expect(r.source).toBeUndefined();
    expect(r.reason).toMatch(/supports a 4th axis/);
    expect(r).toMatchObject({ headX: -180.4, axisY: -108.8, axisZ: -56, from: { headX: "firmware", axisY: "firmware", axisZ: "default" } });
  });

  it("order: manual > setup > file > firmware", () => {
    const setup = { fixtureId: "rotary", stock: undefined, wcs: "G55" as const };
    expect(resolveRotary({ ...base, setup }).source).toBe("setup");
    expect(resolveRotary({ ...base, fileHasA: true }).source).toBe("file");
    expect(resolveRotary({ ...base, setup, fileHasA: true }).source).toBe("setup");
    expect(resolveRotary({ ...base, setup, manual: false })).toMatchObject({ on: false, source: "manual" });
    expect(resolveRotary({ ...base, manual: true })).toMatchObject({ on: true, source: "manual" });
    expect(resolveRotary({ ...base, firmware: { ...fw, installed: true } })).toMatchObject({ on: true, source: "firmware" });
  });

  it("axis position: stock origin, then the rotary setup's WCS, then firmware, then defaults", () => {
    const stock = { kind: "cylinder" as const, axis: "a" as const, diameter: 32.53, length: 80, origin: { x: -140, y: -100, z: -56.265 } };
    const withStock = resolveRotary({ ...base, setup: { fixtureId: "rotary", stock, wcs: "G55" } });
    expect(withStock).toMatchObject({ on: true, axisY: -100, axisZ: -56.265, headX: -180.4, from: { axisY: "stock", axisZ: "stock", headX: "firmware" } });
    expect(withStock.stock).toEqual(stock);
    const wcs = resolveRotary({ ...base, setup: { fixtureId: "rotary", stock: undefined, wcs: "G55" }, wcsOffsets: { G55: { x: -60, y: -101, z: -57 } } });
    expect(wcs).toMatchObject({ axisY: -101, axisZ: -57, from: { axisY: "wcs", axisZ: "wcs" } });
    // a non-rotary setup's WCS says nothing about the axis
    const vise = resolveRotary({ ...base, setup: { fixtureId: "vise", stock: undefined, wcs: "G54" }, wcsOffsets: { G54: { x: -60, y: -101, z: -57 } } });
    expect(vise.from).toEqual({ headX: "firmware", axisY: "firmware", axisZ: "default" });
    // untouched (all-zero) slots are ignored
    const zero = resolveRotary({ ...base, setup: { fixtureId: "rotary", stock: undefined, wcs: "G55" }, wcsOffsets: { G55: { x: 0, y: 0, z: 0 } } });
    expect(zero.from.axisZ).toBe("default");
    const nofw = resolveRotary({ ...base, firmware: undefined, setup: { fixtureId: undefined, stock, wcs: "G55" } });
    expect(nofw).toMatchObject({ headX: -140, from: { headX: "stock" } });
    expect(resolveRotary({ ...base, firmware: undefined })).toMatchObject({ headX: -180, axisY: -108, axisZ: -56, from: { headX: "default", axisY: "default", axisZ: "default" } });
  });
});
