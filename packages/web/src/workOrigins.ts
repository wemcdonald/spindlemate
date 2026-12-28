import { storedSlot, WORK_ORIGINS, workOriginName, workOriginNumber, type Process, type WcsName, type WcsOffset } from "@spindlemate/protocol";

/**
 * What each work origin (G54 … G59.3) holds, for the Work origin picker: which of the open Part's
 * setups use it, which stored values a probe file keeps in it, and its offsets. Pure.
 */

export interface OriginRow {
  wcs: WcsName;
  number: number;
  /** "Work origin 1" */
  name: string;
  /** names of the open Part's setups that zero on it */
  uses: string[];
  /** labels of values the Part's files store in it ("Crown height at X55, A0°") */
  holds: string[];
  offset: WcsOffset | undefined;
  /** false when every axis reads 0 (never set) */
  set: boolean;
  /** G59.1-G59.3: listed under "Show more" unless set or in use */
  extended: boolean;
  /** a Part is open (so "not used" means something) */
  part: boolean;
}

const ZERO = 1e-6;

export function originRows(offsets: Partial<Record<WcsName, WcsOffset>>, process: Process | undefined): OriginRow[] {
  return WORK_ORIGINS.map((wcs) => {
    const offset = offsets[wcs];
    const uses = process ? process.setups.filter((s) => s.wcs === wcs).map((s) => s.name) : [];
    const holds: string[] = [];
    for (const op of process?.ops ?? []) {
      if (op.kind !== "cut") continue;
      for (const st of Object.values(op.stores ?? {})) if (storedSlot(st.from)?.slot === wcs) holds.push(st.label);
    }
    const set = offset !== undefined && [offset.x, offset.y, offset.z, offset.a].some((v) => Math.abs(v) > ZERO);
    return { wcs, number: workOriginNumber(wcs), name: workOriginName(wcs), uses, holds, offset, set, extended: wcs.includes("."), part: process !== undefined };
  });
}

/** One line for the row: "Setup 2: rotary chuck", "probe data", or "" */
export function originUse(r: OriginRow): string {
  if (r.uses.length) return r.uses.join(", ");
  if (r.holds.length) return "probe data";
  return "";
}

/** Detail line: who uses it and what's stored in it; undefined for an empty slot nobody uses. */
export function originDetail(r: OriginRow): string | undefined {
  const parts: string[] = [];
  if (r.uses.length > 1) parts.push(`used by ${r.uses.join(" and ")}`);
  else if (r.uses.length === 1) parts.push("this setup's zero");
  if (r.holds.length) parts.push(r.holds.join(" · "));
  if (!parts.length) return r.set && r.part ? "not used by the open Part" : undefined;
  return parts.join(" · ");
}

/** Compact offsets for the list: the axes that aren't 0, or "not set". */
export function originValues(r: OriginRow): string {
  const o = r.offset;
  if (!o || !r.set) return "not set";
  const f = (v: number) => (Math.round(v * 1000) / 1000).toString();
  return (["x", "y", "z", "a"] as const)
    .filter((k) => Math.abs(o[k]) > ZERO)
    .map((k) => `${k.toUpperCase()} ${f(o[k])}`)
    .join(" · ");
}
