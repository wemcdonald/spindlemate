/** Offer Park for this long after a job ends. */
export const PARK_FOR_MS = 30 * 60_000;
/** The head counts as moved past this (mm): the position is noisy in the last digit. */
const MOVED_MM = 1;

/** Offer to park: the job ended a short while ago, and the head is still where it was left. */
export function parkOffered(left: { endedAt: number; x: number; y: number }, at: { x: number; y: number }, now: number): boolean {
  return now - left.endedAt < PARK_FOR_MS && Math.hypot(at.x - left.x, at.y - left.y) < MOVED_MM;
}
