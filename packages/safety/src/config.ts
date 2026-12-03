import { DEFAULT_SAFETY_CONFIG, type ConfirmCategory, type SafetyConfig, type Vec3 } from "@mc/protocol";

const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

function vec(v: unknown, base: Vec3): Vec3 {
  if (typeof v !== "object" || v === null) return { ...base };
  const o = v as Partial<Record<keyof Vec3, unknown>>;
  return { x: finite(o.x) ? o.x : base.x, y: finite(o.y) ? o.y : base.y, z: finite(o.z) ? o.z : base.z };
}

/**
 * Merges a partial config over DEFAULT_SAFETY_CONFIG. Missing or non-finite numbers fall back to the
 * default; `confirm` toggles merge key by key; a supplied `denylist` replaces the default list.
 */
export function resolveConfig(partial: Partial<SafetyConfig> | undefined): SafetyConfig {
  const d = DEFAULT_SAFETY_CONFIG;
  const p: Partial<SafetyConfig> = typeof partial === "object" && partial !== null ? partial : {};
  const travelIn: Partial<SafetyConfig["travel"]> = typeof p.travel === "object" && p.travel !== null ? p.travel : {};
  const confirm: Partial<Record<ConfirmCategory, boolean>> = { ...d.confirm };
  if (typeof p.confirm === "object" && p.confirm !== null) {
    for (const [k, v] of Object.entries(p.confirm)) if (typeof v === "boolean") confirm[k as ConfirmCategory] = v;
  }
  return {
    clearanceZ: finite(p.clearanceZ) ? p.clearanceZ : d.clearanceZ,
    clearanceTolerance: finite(p.clearanceTolerance) && p.clearanceTolerance >= 0 ? p.clearanceTolerance : d.clearanceTolerance,
    travel: { min: vec(travelIn.min, d.travel.min), max: vec(travelIn.max, d.travel.max) },
    confirm,
    denylist: Array.isArray(p.denylist) ? p.denylist.filter((e): e is string => typeof e === "string") : [...d.denylist],
    positionTolerance: finite(p.positionTolerance) && p.positionTolerance >= 0 ? p.positionTolerance : d.positionTolerance,
    requireProbeCheck: typeof p.requireProbeCheck === "boolean" ? p.requireProbeCheck : true,
  };
}
