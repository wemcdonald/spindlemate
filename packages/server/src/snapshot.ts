import type { SafetySnapshot, Vec3 } from "@mc/protocol";
import type { MachineDriver } from "./driver.js";

/**
 * Build the classifier's machine snapshot from the live driver. Reads `$#` (offsets, TLO) and
 * `$G` (active WCS) each time so predictions use current offsets; failures leave offsets empty,
 * which the classifier treats as unknown (fails closed to confirm).
 */
export async function liveSnapshot(driver: MachineDriver): Promise<SafetySnapshot> {
  const st = driver.lastStatus;
  const wcsOffsets: Record<string, Vec3> = {};
  let toolOffsetZ = 0;
  let activeWcs = "G54";
  const live = driver.connection === "connected" || driver.connection === "stale";
  if (live) {
    try {
      const o = await driver.readOffsets("server");
      for (const [k, v] of Object.entries(o.wcs)) if (v) wcsOffsets[k] = { x: v.x, y: v.y, z: v.z };
      toolOffsetZ = o.tlo ?? 0;
    } catch {
      /* unknown offsets: classifier fails closed */
    }
    try {
      const g = (await driver.command("$G", "server")).join(" ");
      const m = /\bG5(4|5|6|7|8|9)(?:\.\d)?\b/.exec(g);
      if (m) activeWcs = m[0];
    } catch {
      /* keep default */
    }
  }
  return {
    mpos: st && live ? { x: st.mpos.x, y: st.mpos.y, z: st.mpos.z } : undefined,
    homed: driver.homed === true,
    activeWcs,
    wcsOffsets,
    toolOffsetZ,
    state: st?.state ?? "Unknown",
  };
}
