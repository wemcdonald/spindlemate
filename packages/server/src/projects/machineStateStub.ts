/**
 * Stand-in for machineState.ts (built by the machine-state work): derives tool + probe
 * registration from the status report only. The probe signal check (M492.3) is not wired here,
 * so `alive` stays undefined and `probe_registered` requirements stay blocked until the real
 * module replaces this (that is deliberate: incidents 1 and 13 in the brief).
 */
import type { MachineStatus } from "@mc/protocol";
import type { MachineStateView } from "./runs.js";

export function machineStateFromStatus(status: () => MachineStatus | undefined): () => MachineStateView {
  return () => {
    const t = status()?.tool;
    const n = t?.number;
    const which = n === 9999 ? "3d" : n === 0 ? "wired" : undefined;
    return {
      tool: { tool: n, tlo: t?.tlo, toolMz: undefined, refMz: undefined, refMzTool: undefined, readAt: Date.now() },
      probe: { registered: which !== undefined, which, alive: undefined, checkedAt: undefined, message: "Probe signal check is not wired yet" },
    };
  };
}
