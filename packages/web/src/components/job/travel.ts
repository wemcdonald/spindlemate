import type { FileStats, SafetyConfig, Vec3, WcsName, WcsOffset } from "@spindlemate/protocol";

type Envelope = SafetyConfig["travel"];

/**
 * Does a file's toolpath stay inside machine travel? Information for the job strip, not a gate:
 * only "clearly" outside makes Run ask first. Pure (unit-tested).
 *
 * Machine = work + WCS offset + TLO (Z only), the same relation the DRO's Explain shows. For the
 * active WCS the live mpos − wpos already is that sum (it's what the bed uses to place the
 * toolpath); otherwise the `$#` offsets plus the TLO.
 */

/** Beyond this (mm) the file is clearly out of travel and Run asks "Run anyway?". */
export const CLEARLY_OUT_MM = 1;
const EPS = 1e-3;

export type Axis = "x" | "y" | "z";

export interface Overrun {
  axis: Axis;
  side: "min" | "max";
  /** mm past the limit */
  by: number;
}

export type TravelCheck =
  /** nothing to check: no analysis, or no moves */
  | { kind: "none" }
  | { kind: "unknown"; why: string }
  | { kind: "inside"; wcs: string }
  | { kind: "outside"; wcs: string; over: Overrun[]; clearly: boolean };

export interface TravelInput {
  bounds: FileStats["bounds"];
  /** WCS the file selects (FileStats.wcs); empty = it runs in whichever is active */
  fileWcs: readonly string[];
  activeWcs: WcsName | undefined;
  wcsOffsets: Partial<Record<WcsName, WcsOffset>>;
  tlo: number | undefined;
  /** mpos − wpos from the live status: the active WCS offset with the TLO in it */
  live: Vec3 | undefined;
  travel: Envelope;
}

const finite = (v: Vec3 | undefined): v is Vec3 => v !== undefined && Number.isFinite(v.x) && Number.isFinite(v.y) && Number.isFinite(v.z);

/** work → machine translation for `wcs`, or undefined when it isn't known yet. */
export function wcsTranslation(wcs: string, i: Pick<TravelInput, "activeWcs" | "wcsOffsets" | "tlo" | "live">): Vec3 | undefined {
  const active = i.activeWcs ?? "G54";
  if (wcs === active && finite(i.live)) return i.live;
  const o = i.wcsOffsets[wcs as WcsName];
  if (!o) return undefined;
  return { x: o.x, y: o.y, z: o.z + (i.tlo ?? 0) };
}

export function travelCheck(i: TravelInput): TravelCheck {
  const b = i.bounds;
  if (!b) return { kind: "none" };
  const used = [...new Set(i.fileWcs.filter((w) => /^G5[4-9](\.\d)?$/.test(w)))];
  // the bounds don't say which moves ran in which WCS
  if (used.length > 1) return { kind: "unknown", why: `the file uses ${used.join(" and ")}` };
  const wcs = used[0] ?? i.activeWcs ?? "G54";
  const t = wcsTranslation(wcs, i);
  if (!t) return { kind: "unknown", why: `${wcs} offsets not read yet` };
  const over: Overrun[] = [];
  for (const ax of ["x", "y", "z"] as const) {
    const lo = b.min[ax] + t[ax];
    const hi = b.max[ax] + t[ax];
    if (lo < i.travel.min[ax] - EPS) over.push({ axis: ax, side: "min", by: i.travel.min[ax] - lo });
    if (hi > i.travel.max[ax] + EPS) over.push({ axis: ax, side: "max", by: hi - i.travel.max[ax] });
  }
  if (over.length === 0) return { kind: "inside", wcs };
  return { kind: "outside", wcs, over, clearly: over.some((o) => o.by > CLEARLY_OUT_MM) };
}

const mm = (n: number): string => (n >= 10 ? n.toFixed(0) : n >= 1 ? n.toFixed(1) : n.toFixed(2));

/** "X by 12 mm, Z by 0.4 mm" */
export function overrunText(over: readonly Overrun[]): string {
  return over.map((o) => `${o.axis.toUpperCase()}${o.side === "min" ? "-" : "+"} by ${mm(o.by)} mm`).join(", ");
}

/** Chip text and tone for the strip. */
export function travelChip(c: TravelCheck): { text: string; tone: "ok" | "warn" | "bad" | "plain"; title: string } | undefined {
  switch (c.kind) {
    case "none":
      return undefined;
    case "unknown":
      return { text: "travel: unknown", tone: "plain", title: `Can't check machine travel: ${c.why}. Read offsets ($#) to check.` };
    case "inside":
      return { text: "✓ inside travel", tone: "ok", title: `The toolpath stays inside machine travel with the current ${c.wcs} zero` };
    case "outside":
      return {
        text: c.clearly ? "outside travel" : "at the travel limit",
        tone: c.clearly ? "bad" : "warn",
        title: `With the current ${c.wcs} zero the toolpath goes past machine travel: ${overrunText(c.over)}`,
      };
  }
}
