import { entryPlunges, run } from "@mc/gcode";
import { parseGcodeTools, type FileStats } from "@mc/protocol";

/** File stats for the library, via the G-code interpreter. */
export function analyzeGcode(text: string): FileStats | undefined {
  const r = run(text);
  const b = r.bounds.work;
  return {
    lines: r.lineCount,
    bounds: b ? { min: { x: b.min.x, y: b.min.y, z: b.min.z }, max: { x: b.max.x, y: b.max.y, z: b.max.z } } : undefined,
    estimatedSec: Math.round(r.estimatedSeconds),
    tools: r.toolsUsed,
    wcs: r.wcsUsed.map(String),
    spindleMax: r.spindleMax,
    warnings: r.unsupportedLines,
    errors: r.errors.length,
    headerTools: parseGcodeTools(text),
    entryPlunges: entryPlunges(text),
  };
}
