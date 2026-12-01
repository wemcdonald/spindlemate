/**
 * Rotary (4th axis, A about X) module: what the firmware can tell us, and how the UI decides
 * whether to draw it. Research: ~/plans/makera-controller/research/rotary.md.
 *
 * MakeraZ1Firmware has no "module mounted" report. It exposes:
 *  - `FuncSetting` bit 0 (factory "A_Axis_home_enable", Kernel.cpp:1257) in every status report's
 *    `|C:model,FuncSetting,inch,abs` field (Kernel.cpp:530-547): the machine can home A.
 *  - config keys `coordinate.anchor1_x/y` and `coordinate.rotation_offset_x/y/z`
 *    (configZ1.default:405-417), read with `config-get sd <key>` (Configurator.cpp:30-60, a pure
 *    read). Axis Y = anchor1_y + rotation_offset_y; 4-axis work X0 (headstock face) = anchor1_x +
 *    rotation_offset_x. The axis Z is only known after a 4-axis Z probe (it sets the WCS Z to the
 *    axis, ATCHandler.cpp:414-480).
 */
import type { Setup, StockModel } from "./project.js";

/** Config keys read for the rotary module, in the order they're read. */
export const ROTARY_CONFIG_KEYS = [
  "coordinate.anchor1_x",
  "coordinate.anchor1_y",
  "coordinate.rotation_offset_x",
  "coordinate.rotation_offset_y",
  "coordinate.rotation_offset_z",
] as const;
export type RotaryConfigKey = (typeof ROTARY_CONFIG_KEYS)[number];

export interface FuncSetting {
  /** bit 0: A axis homing enabled (factory flag; the hardware variant supports the rotary) */
  aHome: boolean;
  /** bit 1: C axis homing enabled */
  cHome: boolean;
  /** bit 2: automatic tool changer */
  atc: boolean;
  /** bit 3: CE1 expansion */
  ce1: boolean;
}

export function decodeFuncSetting(n: number | undefined): FuncSetting | undefined {
  if (n === undefined || !Number.isInteger(n) || n < 0) return undefined;
  return { aHome: (n & 1) !== 0, cHome: (n & 2) !== 0, atc: (n & 4) !== 0, ce1: (n & 8) !== 0 };
}

export interface ConfigGetReply {
  source: string;
  key: string;
  /** undefined: "is not in config" */
  value: string | undefined;
}

/** Parse a `config-get [source] key` reply: `sd: key is set to value` / `cached: key is not in config`. */
export function parseConfigGet(lines: readonly string[]): ConfigGetReply | undefined {
  for (const raw of lines) {
    const l = raw.trim();
    const set = /^(\w+):\s*(\S+)\s+is set to\s+(.*?)\s*$/.exec(l);
    if (set) return { source: set[1]!, key: set[2]!, value: set[3]! };
    const missing = /^(\w+):\s*(\S+)\s+is not in config\s*$/.exec(l);
    if (missing) return { source: missing[1]!, key: missing[2]!, value: undefined };
  }
  return undefined;
}

/** Leading number of a config value ("12.0", "12.0 # comment"); undefined if it isn't one. */
export function configNumber(v: string | undefined): number | undefined {
  if (v === undefined) return undefined;
  const m = /^\s*(-?\d*\.?\d+(?:e[-+]?\d+)?)/i.exec(v);
  if (!m) return undefined;
  const n = Number(m[1]);
  return Number.isFinite(n) ? n : undefined;
}

export type RotaryConfig = Partial<Record<RotaryConfigKey, number>>;

/** What the server knows about the rotary from the firmware. */
export interface RotaryState {
  /** The firmware can't report a mounted module, so the server leaves this undefined. */
  installed: boolean | undefined;
  /** Who said `installed`; undefined while nobody has. */
  source: RotarySource | undefined;
  /** FuncSetting bit 0 (A homing enabled) from the status `C:` field. */
  capable: boolean | undefined;
  /** Raw FuncSetting value. */
  funcSetting: number | undefined;
  /** Machine X of the 4-axis work X0 (headstock face): anchor1_x + rotation_offset_x. */
  headX: number | undefined;
  /** Machine Y of the rotary axis: anchor1_y + rotation_offset_y. */
  axisY: number | undefined;
  /** Machine Z of the axis: not in config (only a 4-axis Z probe finds it). */
  axisZ: number | undefined;
  /** Height of the probed headstock surface above the axis (rotation_offset_z). */
  probeAboveAxis: number | undefined;
  /** Values read with `config-get sd`. */
  config: RotaryConfig;
  /** When the config keys were last read; undefined if never. */
  readAt: number | undefined;
  /** Why the config read failed, if it did. */
  error: string | undefined;
}

export type RotarySource = "firmware" | "setup" | "file" | "manual";

export const EMPTY_ROTARY_STATE: RotaryState = {
  installed: undefined,
  source: undefined,
  capable: undefined,
  funcSetting: undefined,
  headX: undefined,
  axisY: undefined,
  axisZ: undefined,
  probeAboveAxis: undefined,
  config: {},
  readAt: undefined,
  error: undefined,
};

/** Derive machine positions from the config keys (undefined when a needed key is missing). */
export function rotaryGeometry(c: RotaryConfig): Pick<RotaryState, "headX" | "axisY" | "probeAboveAxis"> {
  const ax = c["coordinate.anchor1_x"], ay = c["coordinate.anchor1_y"];
  const ox = c["coordinate.rotation_offset_x"], oy = c["coordinate.rotation_offset_y"], oz = c["coordinate.rotation_offset_z"];
  return {
    headX: ax !== undefined && ox !== undefined ? ax + ox : undefined,
    axisY: ay !== undefined && oy !== undefined ? ay + oy : undefined,
    probeAboveAxis: oz,
  };
}

// ---------------------------------------------------------------------------
// resolving "4th axis mode" (shared so the server, MCP and web agree)
// ---------------------------------------------------------------------------

/** A setup is rotary when its fixture says so or its stock is a cylinder on the A axis. */
export function isRotarySetup(s: Pick<Setup, "fixtureId" | "stock"> | undefined): boolean {
  if (!s) return false;
  if (s.stock?.kind === "cylinder" && s.stock.axis === "a") return true;
  return s.fixtureId !== undefined && /rotary|4th|fourth|chuck|a[- ]?axis/i.test(s.fixtureId);
}

export interface RotaryInputs {
  firmware: RotaryState | undefined;
  /** The setup of the active run's current (or next) op. */
  setup: Pick<Setup, "fixtureId" | "stock" | "wcs"> | undefined;
  /** Machine-coordinate WCS offsets (from `$#`), to find a rotary setup's axis. */
  wcsOffsets: Partial<Record<string, { x: number; y: number; z: number }>>;
  /** The toolpath shown on the bed has A moves (Carvera Controller's rule). */
  fileHasA: boolean;
  /** The browser's "4th axis" toggle: true/false forces it, undefined = automatic. */
  manual: boolean | undefined;
  /** Fallback positions (Settings → Machine). */
  defaults: { headX: number; axisY: number; axisZ: number };
}

export type AxisSource = "stock" | "wcs" | "firmware" | "default";

export interface ResolvedRotary {
  /** Draw the module. */
  on: boolean;
  /** Why it is (or isn't) on; undefined = nothing says so. */
  source: RotarySource | undefined;
  /** Plain-words reason for the UI. */
  reason: string;
  headX: number;
  axisY: number;
  axisZ: number;
  from: { headX: AxisSource; axisY: AxisSource; axisZ: AxisSource };
  /** Stock mounted in the chuck (a cylinder on A), if the setup has one. */
  stock: Extract<StockModel, { kind: "cylinder" }> | undefined;
}

const nonZero = (o: { x: number; y: number; z: number } | undefined): o is { x: number; y: number; z: number } =>
  o !== undefined && (o.x !== 0 || o.y !== 0 || o.z !== 0);

/**
 * Decide whether the bed shows the rotary, and where its axis is.
 * On: manual override if set; else the setup is rotary; else the file has A moves; else the
 * firmware's `installed` (never set today). Positions: the setup's cylinder stock origin, else the
 * rotary setup's WCS (a 4-axis origin has Y0/Z0 on the axis), else firmware config, else defaults.
 */
export function resolveRotary(i: RotaryInputs): ResolvedRotary {
  const rotarySetup = isRotarySetup(i.setup);
  let on: boolean, source: RotarySource | undefined, reason: string;
  if (i.manual !== undefined) {
    on = i.manual;
    source = "manual";
    reason = i.manual ? "4th axis turned on by hand" : "4th axis turned off by hand";
  } else if (rotarySetup) {
    on = true;
    source = "setup";
    reason = "the current setup uses the rotary";
  } else if (i.fileHasA) {
    on = true;
    source = "file";
    reason = "the toolpath has A moves";
  } else if (i.firmware?.installed !== undefined) {
    on = i.firmware.installed;
    source = "firmware";
    reason = i.firmware.installed ? "the machine reports the rotary" : "the machine reports no rotary";
  } else {
    on = false;
    source = undefined;
    reason = i.firmware?.capable ? "the machine supports a 4th axis, but nothing says it's in use" : "nothing says the 4th axis is in use";
  }
  const stock = i.setup?.stock?.kind === "cylinder" && i.setup.stock.axis === "a" ? i.setup.stock : undefined;
  const wcs = rotarySetup && i.setup ? i.wcsOffsets[i.setup.wcs] : undefined;
  const wcsOk = nonZero(wcs) ? wcs : undefined;
  const fw = i.firmware;
  const pick = (vals: [AxisSource, number | undefined][], fallback: number): [AxisSource, number] => {
    for (const [s, v] of vals) if (v !== undefined && Number.isFinite(v)) return [s, v];
    return ["default", fallback];
  };
  const [ySrc, axisY] = pick([["stock", stock?.origin.y], ["wcs", wcsOk?.y], ["firmware", fw?.axisY]], i.defaults.axisY);
  const [zSrc, axisZ] = pick([["stock", stock?.origin.z], ["wcs", wcsOk?.z], ["firmware", fw?.axisZ]], i.defaults.axisZ);
  const [xSrc, headX] = pick([["firmware", fw?.headX], ["stock", stock?.origin.x]], i.defaults.headX);
  return { on, source, reason, headX, axisY, axisZ, from: { headX: xSrc, axisY: ySrc, axisZ: zSrc }, stock };
}
