import type { ProbeResult } from "./plans.js";

/** Parse a Smoothieware probe report: `[PRB:x,y,z[,a]:1]` (1 = contact). */
export function parseProbe(line: string): ProbeResult | undefined {
  const m = /^\[PRB:(-?[\d.]+),(-?[\d.]+),(-?[\d.]+)(?:,[^:]*)?:(\d)\]$/.exec(line.trim());
  return m ? { x: Number(m[1]), y: Number(m[2]), z: Number(m[3]), success: m[4] === "1" } : undefined;
}
