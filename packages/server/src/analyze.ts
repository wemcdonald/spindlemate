import { entryPlunges, run, timeCurve } from "@spindlemate/gcode";
import { Z1_MOTION_LIMITS } from "makera-z1";
import { parseGcodeTools, type FileStats, type JobEstimate } from "@spindlemate/protocol";

/** Bump when the time estimate changes, so the library recomputes stored estimates. */
export const ESTIMATE_VERSION = 2;

/** File stats for the library, via the G-code interpreter. */
export function analyzeGcode(text: string): FileStats | undefined {
  const r = run(text, {}, { motion: Z1_MOTION_LIMITS });
  const b = r.bounds.work;
  return {
    lines: r.lineCount,
    bounds: b ? { min: { x: b.min.x, y: b.min.y, z: b.min.z }, max: { x: b.max.x, y: b.max.y, z: b.max.z } } : undefined,
    estimatedSec: Math.round(r.estimatedSeconds),
    estimateVersion: ESTIMATE_VERSION,
    tools: r.toolsUsed,
    wcs: r.wcsUsed.map(String),
    spindleMax: r.spindleMax,
    warnings: r.unsupportedLines,
    errors: r.errors.length,
    headerTools: parseGcodeTools(text),
    entryPlunges: entryPlunges(text),
  };
}

/** A job's run-time estimate and its time-per-line curve, for "time left" while it runs. */
export function estimateJob(text: string): JobEstimate {
  const r = run(text, {}, { motion: Z1_MOTION_LIMITS });
  return { totalSec: Math.round(r.estimatedSeconds), curve: timeCurve({ seconds: r.estimatedSeconds, atLine: r.timeAtLine }) };
}
