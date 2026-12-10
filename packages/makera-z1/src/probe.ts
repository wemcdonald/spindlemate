/**
 * Parsers for probe results (`[PRB:x,y,z:s]`) and `$#` parameter dumps.
 *
 * Formats from MakeraZ1Firmware (see ~/plans/makera-controller/research/probing-wcs.md):
 *  - probe result: ZProbe.cpp:599 `[PRB:%1.3f,%1.3f,%1.3f:%d]`, machine coordinates, s = 1 triggered.
 *  - `$#`: SimpleShell.cpp:1414 grblDP_command: nine `[G54..G59.3:x,y,z,a,b]` lines, `[G28:x,y,z]`,
 *    `[G30:x,y,z]`, `[G92:x,y,z,a,b]`, `[TL0:z]` (sic, firmware typo; verbose form is
 *    `[Tool Offset:x,y,z]`), `[PRB:x,y,z:s]` (4 decimals), then `ok`.
 */

export interface ProbeResult {
  /** machine coordinates where the move stopped */
  x: number;
  y: number;
  z: number;
  /** a is never emitted by the Z1 firmware; present for callers that extend the format */
  a?: number | undefined;
  /** true when the probe triggered during the move */
  success: boolean;
}

export type WcsName = "G54" | "G55" | "G56" | "G57" | "G58" | "G59" | "G59.1" | "G59.2" | "G59.3";

export interface WcsOffset {
  x: number;
  y: number;
  z: number;
  a: number;
  b: number;
}

export interface Offsets {
  /** work coordinate offsets keyed by name; the Z1 reports all nine (G54-G59.3) */
  wcs: Partial<Record<WcsName, WcsOffset>>;
  g28?: { x: number; y: number; z: number } | undefined;
  g30?: { x: number; y: number; z: number } | undefined;
  g92?: WcsOffset | undefined;
  /** tool length offset (Z) */
  tlo?: number | undefined;
  /** last probe result */
  prb?: ProbeResult | undefined;
}

const NUM = /^-?\d*\.?\d+$/;

function nums(s: string): number[] | undefined {
  const parts = s.split(",").map((p) => p.trim());
  if (parts.some((p) => !NUM.test(p))) return undefined;
  return parts.map(Number);
}

/** Parse `[PRB:x,y,z:1]`. Returns undefined for anything else. */
export function parseProbeLine(line: string): ProbeResult | undefined {
  const m = /^\[PRB:([^\]:]+):([01])\]$/.exec(line.trim());
  if (!m) return undefined;
  const n = nums(m[1]!);
  if (!n || n.length < 3) return undefined;
  return { x: n[0]!, y: n[1]!, z: n[2]!, ...(n[3] !== undefined ? { a: n[3] } : {}), success: m[2] === "1" };
}

const WCS_NAMES: readonly string[] = ["G54", "G55", "G56", "G57", "G58", "G59", "G59.1", "G59.2", "G59.3"];

/** Parse the lines of a `$#` (or `get wcs`) reply. Unknown lines (ok, [current WCS], etc.) are ignored. */
export function parseOffsets(lines: readonly string[]): Offsets {
  const out: Offsets = { wcs: {} };
  for (const raw of lines) {
    const line = raw.trim();
    const prb = parseProbeLine(line);
    if (prb) {
      out.prb = prb;
      continue;
    }
    const m = /^\[([^:\]]+):([^\]]+)\]$/.exec(line);
    if (!m) continue;
    const key = m[1]!;
    const n = nums(m[2]!);
    if (!n || n.length === 0) continue;
    const full = (): WcsOffset => ({ x: n[0] ?? 0, y: n[1] ?? 0, z: n[2] ?? 0, a: n[3] ?? 0, b: n[4] ?? 0 });
    if (WCS_NAMES.includes(key)) out.wcs[key as WcsName] = full();
    else if (key === "G92") out.g92 = full();
    else if (key === "G28" && n.length >= 3) out.g28 = { x: n[0]!, y: n[1]!, z: n[2]! };
    else if (key === "G30" && n.length >= 3) out.g30 = { x: n[0]!, y: n[1]!, z: n[2]! };
    else if (key === "TL0" || key === "TLO") out.tlo = n[0]!;
    else if (key === "Tool Offset" && n.length >= 3) out.tlo = n[2]!;
  }
  return out;
}
