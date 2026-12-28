import { DEFAULT_SAFETY_CONFIG, TRUST_DEFAULTS, type ConfirmCategory, type SafetyConfig, type Vec3 } from "@spindlemate/protocol";

const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
/** A non-negative finite number, else the default (also for NaN or a negative value). */
const nonNeg = (v: unknown, d: number): number => (finite(v) && v >= 0 ? v : d);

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
    useKnownSurfaces: typeof p.useKnownSurfaces === "boolean" ? p.useKnownSurfaces : true,
    surfaceRadius: nonNeg(p.surfaceRadius, TRUST_DEFAULTS.surfaceRadius),
    surfaceClearance: nonNeg(p.surfaceClearance, TRUST_DEFAULTS.surfaceClearance),
    probeOvertravel: nonNeg(p.probeOvertravel, TRUST_DEFAULTS.probeOvertravel),
    surfaceTtlMs: nonNeg(p.surfaceTtlMs, TRUST_DEFAULTS.surfaceTtlMs),
    rotaryClearance: nonNeg(p.rotaryClearance, TRUST_DEFAULTS.rotaryClearance),
    rotaryMinRadius: nonNeg(p.rotaryMinRadius, TRUST_DEFAULTS.rotaryMinRadius),
  };
}
