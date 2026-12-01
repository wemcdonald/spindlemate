/**
 * Parsers for the Z1 tool-table replies.
 *
 * From MakeraZ1Firmware src/modules/tools/atc/ATCHandler.cpp (see
 * ~/plans/makera-controller/research/tool-state.md):
 *  - `M498` (:2744-2750) prints the EEPROM copy of the tool data, five lines then `ok`:
 *      EEPRROM Data: TOOL:%d
 *      EEPRROM Data: TLO:%1.3f
 *      EEPRROM Data: TOOLMZ:%1.3f
 *      EEPRROM Data: REFMZ:%1.3f
 *      EEPRROM Data: G54: %1.3f, %1.3f, %1.3f
 *    ("EEPRROM" is the firmware's spelling; we accept "EEPROM" too.)
 *  - `M492.3` (:2172-2207) prints nothing when the probe triggered within the last 10 s
 *    (probe_detect, :1816-1829); otherwise it halts (reason 12, PROBE_INVALID) and prints
 *    `ERROR: Probe dead or not set, please charge or set first!` (manual tool change Z1) or
 *    `ERROR: Wireless probe dead or not set, please charge or set first!` (ATC machines).
 */

export interface ToolTable {
  tool: number | undefined;
  tlo: number | undefined;
  toolMz: number | undefined;
  refMz: number | undefined;
  g54: { x: number; y: number; z: number } | undefined;
}

const NUM = "(-?\\d*\\.?\\d+)";
const M498_RE = new RegExp(`^EEP?R?ROM\\s+Data:\\s*(TOOL|TLO|TOOLMZ|REFMZ)\\s*:\\s*${NUM}\\s*$`, "i");
const M498_G54_RE = new RegExp(`^EEP?R?ROM\\s+Data:\\s*G54\\s*:\\s*${NUM}\\s*,\\s*${NUM}\\s*,\\s*${NUM}\\s*$`, "i");

/** One M498 line -> the field it carries, or undefined. */
export function parseM498Line(line: string): Partial<ToolTable> | undefined {
  const t = line.trim();
  const g = M498_G54_RE.exec(t);
  if (g) return { g54: { x: Number(g[1]), y: Number(g[2]), z: Number(g[3]) } };
  const m = M498_RE.exec(t);
  if (!m) return undefined;
  const v = Number(m[2]);
  if (!Number.isFinite(v)) return undefined;
  switch (m[1]!.toUpperCase()) {
    case "TOOL":
      return { tool: Math.round(v) };
    case "TLO":
      return { tlo: v };
    case "TOOLMZ":
      return { toolMz: v };
    case "REFMZ":
      return { refMz: v };
  }
  return undefined;
}

/** Parse the lines of an `M498` reply. Fields missing from the reply are undefined. */
export function parseM498(lines: readonly string[]): ToolTable {
  const out: ToolTable = { tool: undefined, tlo: undefined, toolMz: undefined, refMz: undefined, g54: undefined };
  for (const l of lines) {
    const f = parseM498Line(l);
    if (f) Object.assign(out, f);
  }
  return out;
}

/** Firmware text that means the probe signal check failed (M492.3), wherever it shows up. */
export const PROBE_DEAD_RE = /probe dead or not set/i;

export interface ProbeCheckResult {
  /** true: passed; false: firmware reported the probe dead / not set; undefined: no verdict (e.g. error). */
  alive: boolean | undefined;
  message: string | undefined;
}

/**
 * Interpret the reply to `M492.3`. The firmware is silent on success (just `ok`), and prints the
 * "dead or not set" error (and halts) on failure. Anything else (an unrelated error, no `ok`) gives
 * no verdict.
 */
export function parseProbeCheck(lines: readonly string[]): ProbeCheckResult {
  const dead = lines.find((l) => PROBE_DEAD_RE.test(l));
  if (dead) return { alive: false, message: dead.trim() };
  const err = lines.find((l) => /^(error|alarm)/i.test(l.trim()));
  if (err) return { alive: undefined, message: err.trim() };
  if (lines.some((l) => /^ok\b/i.test(l.trim()))) return { alive: true, message: undefined };
  return { alive: undefined, message: undefined };
}

/** Active WCS from a `$G` reply (e.g. `[G0 G54 G17 G21 G90 G94 M0 M5 M9 T1 F2000 S0]`). */
export function parseActiveWcs(lines: readonly string[]): string | undefined {
  const m = /\bG5(?:4|5|6|7|8|9)(?:\.[1-3])?(?![\d.])/.exec(lines.join(" "));
  return m ? m[0] : undefined;
}

/** Probe tool numbers on the Z1: T9999 = 3D (wireless) probe, T0 = wired probe. */
export function probeKindOf(tool: number | undefined): "3d" | "wired" | undefined {
  if (tool === 9999) return "3d";
  if (tool === 0) return "wired";
  return undefined;
}
