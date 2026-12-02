import type { JogAxis, SafetyConfig } from "@mc/protocol";

/**
 * Shorten a relative jog so it ends inside the travel envelope (0.001 mm margin). It never lengthens a
 * move: outside the envelope, moving back in is unrestricted and moving further out returns 0. Returns 0
 * at the limit. A/B and unknown position/travel pass through.
 */
export function clampJog(axis: JogAxis, distance: number, mpos: { x: number; y: number; z: number } | undefined, travel: SafetyConfig["travel"] | undefined): number {
  if (!travel || !mpos || (axis !== "x" && axis !== "y" && axis !== "z")) return distance;
  const cur = mpos[axis];
  const lo = travel.min[axis] + 0.001;
  const hi = travel.max[axis] - 0.001;
  const target = distance > 0 ? Math.min(cur + distance, Math.max(cur, hi)) : Math.max(cur + distance, Math.min(cur, lo));
  return Math.round((target - cur) * 1000) / 1000;
}
