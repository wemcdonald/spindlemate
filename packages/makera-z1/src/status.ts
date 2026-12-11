/**
 * Parsers for Z1 text payloads. Formats confirmed against a real Z1 on firmware
 * 1.0.12.0.1.8 (see test/fixtures), in use on 1.1.4, and MakeraZ1Firmware (Kernel.cpp status report).
 */

export const MACHINE_STATES = ["Idle", "Run", "Hold", "Home", "Alarm", "Sleep", "Pause", "Wait", "Tool", "Door", "Jog", "Check"] as const;
export type MachineState = (typeof MACHINE_STATES)[number] | `Unknown:${string}`;

export interface Axes {
  x: number;
  y: number;
  z: number;
  a: number | undefined;
  b: number | undefined;
}

export interface MachineStatus {
  state: MachineState;
  mpos: Axes;
  wpos: Axes;
  /** F: current, target, override% */
  feed: { current: number; target: number; overridePct: number } | undefined;
  /** S: current rpm, target rpm, override%, then optional extras (vacuum, temps...) */
  spindle: { current: number; target: number; overridePct: number; extra: number[] } | undefined;
  /** T: tool number, tool length offset, then optional extras */
  tool: { number: number; tlo: number; extra: number[] } | undefined;
  /** P: job progress (lines played, percent, elapsed seconds, [playing], [parsed]) */
  progress: { lines: number; percent: number; elapsedSec: number; extra: number[] } | undefined;
  /** H: halt / alarm reason code */
  haltReason: number | undefined;
  /** C: model, function, inch mode, absolute mode */
  config: { model: number; func: number; inch: boolean; absolute: boolean } | undefined;
  /**
   * L: laser mode on, laser firing, test beam on, power (%), power scale (%) (MakeraZ1Firmware
   * Kernel.cpp get_laser_status). Undefined when the status has no L: field.
   */
  laser: { mode: boolean; on: boolean; testing: boolean; power: number; scale: number } | undefined;
  /** Every field keyed by tag, raw string value (including ones parsed above). */
  raw: Record<string, string>;
}

function nums(s: string): number[] {
  return s.split(",").map((v) => Number(v.trim()));
}

function axes(s: string | undefined): Axes {
  const n = s ? nums(s) : [];
  return { x: n[0] ?? NaN, y: n[1] ?? NaN, z: n[2] ?? NaN, a: n[3], b: n[4] };
}

function toState(s: string): MachineState {
  return (MACHINE_STATES as readonly string[]).includes(s) ? (s as MachineState) : `Unknown:${s}`;
}

/** Parse `<State|MPos:...|WPos:...|...>`. Returns undefined if not a status line. */
export function parseStatus(line: string): MachineStatus | undefined {
  const t = line.trim();
  if (!t.startsWith("<") || !t.endsWith(">")) return undefined;
  const parts = t.slice(1, -1).split("|");
  const stateStr = parts.shift();
  if (stateStr === undefined) return undefined;
  const raw: Record<string, string> = {};
  for (const p of parts) {
    const idx = p.indexOf(":");
    if (idx < 0) raw[p] = "";
    else raw[p.slice(0, idx)] = p.slice(idx + 1);
  }
  if (raw["MPos"] === undefined) return undefined;
  const f = raw["F"] ? nums(raw["F"]) : undefined;
  const s = raw["S"] ? nums(raw["S"]) : undefined;
  const tl = raw["T"] ? nums(raw["T"]) : undefined;
  const pr = raw["P"] ? nums(raw["P"]) : undefined;
  const c = raw["C"] ? nums(raw["C"]) : undefined;
  const l = raw["L"] ? nums(raw["L"]) : undefined;
  return {
    state: toState(stateStr),
    mpos: axes(raw["MPos"]),
    wpos: axes(raw["WPos"] ?? raw["MPos"]),
    feed: f ? { current: f[0] ?? 0, target: f[1] ?? 0, overridePct: f[2] ?? 100 } : undefined,
    spindle: s ? { current: s[0] ?? 0, target: s[1] ?? 0, overridePct: s[2] ?? 100, extra: s.slice(3) } : undefined,
    tool: tl ? { number: tl[0] ?? 0, tlo: tl[1] ?? 0, extra: tl.slice(2) } : undefined,
    progress: pr ? { lines: pr[0] ?? 0, percent: pr[1] ?? 0, elapsedSec: pr[2] ?? 0, extra: pr.slice(3) } : undefined,
    haltReason: raw["H"] !== undefined ? Number(raw["H"]) : undefined,
    config: c ? { model: c[0] ?? 0, func: c[1] ?? 0, inch: c[2] === 1, absolute: c[3] === 1 } : undefined,
    laser: l && l.length >= 3 ? { mode: l[0] === 1, on: l[1] === 1, testing: l[2] === 1, power: l[3] ?? 0, scale: l[4] ?? 100 } : undefined,
    raw,
  };
}

export interface Diagnose {
  /** tag -> numeric values, e.g. S: [on, rpm, ...], RSSI: [-73] */
  fields: Record<string, number[]>;
  rssi: number | undefined;
  eStop: boolean | undefined;
}

/** Parse `{S:0,12000|L:0,0|...|RSSI:-73}`. */
export function parseDiagnose(line: string): Diagnose | undefined {
  const t = line.trim();
  if (!t.startsWith("{") || !t.endsWith("}")) return undefined;
  const fields: Record<string, number[]> = {};
  for (const p of t.slice(1, -1).split("|")) {
    const idx = p.indexOf(":");
    if (idx < 0) continue;
    fields[p.slice(0, idx)] = nums(p.slice(idx + 1));
  }
  const i = fields["I"];
  return { fields, rssi: fields["RSSI"]?.[0], eStop: i ? i[0] === 1 : undefined };
}

export interface DiscoveryInfo {
  name: string;
  ip: string;
  port: number;
  busy: boolean;
  state: string | undefined;
}

/** Parse UDP 3333 broadcast `name,ip,port,busy[,state]`. */
export function parseDiscovery(datagram: string): DiscoveryInfo | undefined {
  const p = datagram.trim().split(",");
  if (p.length < 4) return undefined;
  const port = Number(p[2]);
  if (!p[0] || !p[1] || !Number.isFinite(port)) return undefined;
  return { name: p[0], ip: p[1], port, busy: p[3] === "1", state: p[4] };
}

export interface FileEntry {
  name: string;
  isDir: boolean;
  size: number;
  /** YYYYMMDDHHMMSS as on the machine (machine-local time) */
  modified: string;
}

/** Parse `ls -s` output (0x83 payloads). Lines: `name[/]  size YYYYMMDDHHMMSS`. */
export function parseFileList(text: string): FileEntry[] {
  const out: FileEntry[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    const m = /^(.*?)\s+(\d+)\s+(\d{14})$/.exec(line);
    if (!m || m[1] === undefined || m[2] === undefined || m[3] === undefined) continue;
    let name = m[1].trim();
    const isDir = name.endsWith("/");
    if (isDir) name = name.slice(0, -1);
    out.push({ name, isDir, size: Number(m[2]), modified: m[3] });
  }
  return out;
}

/** Parse `key = value` replies (version, model, sn, ftype). */
export function parseKeyValue(line: string): { key: string; value: string } | undefined {
  const m = /^\s*([\w-]+)\s*=\s*(.*?)\s*$/.exec(line);
  if (!m || m[1] === undefined || m[2] === undefined) return undefined;
  return { key: m[1], value: m[2] };
}

/** Escape a path for the wire: space -> 0x01, ? & ! ~ -> 0x02..0x05. */
export function escapePath(path: string): string {
  return path.replace(/ /g, "\x01").replace(/\?/g, "\x02").replace(/&/g, "\x03").replace(/!/g, "\x04").replace(/~/g, "\x05");
}
