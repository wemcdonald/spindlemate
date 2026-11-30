import type { FileStats } from "@mc/protocol";

/** Placeholder until @mc/gcode lands; returns undefined (no stats). */
export function analyzeGcode(_text: string): FileStats | undefined {
  return undefined;
}
