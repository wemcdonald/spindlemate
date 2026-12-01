import { parseActiveWcs, probeKindOf, type SafetySnapshot, type Vec3 } from "@mc/protocol";
import type { MachineDriver } from "./driver.js";

/** Where the snapshot gets probe registration + signal state (MachineStateService). */
export interface ProbeStateSource {
  /** undefined = unknown (the classifier then blocks probing). */
  probeSnapshot(): SafetySnapshot["probe"];
}

/**
 * Build the classifier's machine snapshot from the live driver. Reads `$#` (offsets, TLO) and
 * `$G` (active WCS) each time so predictions use current offsets; failures leave offsets empty,
 * which the classifier treats as unknown (fails closed to confirm). The active tool comes from the
 * status `T:` field; probe state from the machine-state service when given, else derived from the
 * active tool alone (signal unchecked).
 */
export async function liveSnapshot(driver: MachineDriver, probes?: ProbeStateSource): Promise<SafetySnapshot> {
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
      activeWcs = parseActiveWcs(await driver.command("$G", "server")) ?? activeWcs;
    } catch {
      /* keep default */
    }
  }
  const tool = live ? st?.tool?.number : undefined;
  let probe: SafetySnapshot["probe"];
  if (probes) probe = probes.probeSnapshot();
  else if (tool !== undefined) probe = { registered: probeKindOf(tool) !== undefined, alive: undefined };
  return {
    mpos: st && live ? { x: st.mpos.x, y: st.mpos.y, z: st.mpos.z } : undefined,
    homed: driver.homed === true,
    activeWcs,
    wcsOffsets,
    toolOffsetZ,
    state: st?.state ?? "Unknown",
    tool,
    probe,
  };
}
