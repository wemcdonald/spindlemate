/**
 * The Z1's dust and air helpers and the wired probe's laser, as Makera Studio sets them before a
 * job (MakeraZ1Firmware SimpleShell.cpp / Laser.cpp / ATCHandler.cpp / SpindleControl.cpp):
 *
 * - Suction: the dust collector socket ("extend out"), switched by hand with M851 / M852.
 * - Auto vacuum (M331 / M332): the firmware switches the suction on with the spindle (M3) and off
 *   with it (M5).
 * - Auto blow (M331.1 [S0-100] / M332.1): the spindle fan blows at S% while the spindle runs.
 * - Auto bed clean (M331.2 / M332.2): when a job completes, the firmware runs M486.1, which sweeps
 *   the head over the bed with suction on. It moves X and Y at whatever Z the file ended at.
 * - Probe laser (M494.1 on, M494.2 off): the wired probe's laser (the "toolsensor" switch).
 *   M494.0 also turns it on, but the firmware turns that off after 5 minutes or when a cutter is
 *   the active tool; M494.1 stays on until M494.2.
 *
 * The modes are firmware flags: they stay set for every job until changed or a reset. The status
 * line reports them in `S:` (cur, target, override, vacuum, spindle °C, power °C, blow, bed clean,
 * 0, static removal); diagnose reports the suction (`G:` light, beep, ext-in Hz, ext-out state,
 * ext-out value) and the probe laser (`T:`).
 */
import type { Diagnose, MachineStatus } from "./status.js";

export interface AccessoryState {
  /** Dust collector socket on (diagnose G[3]). */
  suction: boolean | undefined;
  /** Auto vacuum mode: suction follows the spindle (status S extra[0]). */
  autoVacuum: boolean | undefined;
  /** Auto blow mode: spindle fan while the spindle runs (status S extra[3]). */
  autoBlow: boolean | undefined;
  /** Auto bed clean after a job completes (status S extra[4]). */
  autoBedClean: boolean | undefined;
  /** Wired probe laser on (diagnose T[0]). */
  probeLaser: boolean | undefined;
}

const flag = (v: number | undefined): boolean | undefined => (v === undefined || !Number.isFinite(v) ? undefined : v !== 0);

export function accessoryState(st: MachineStatus | undefined, d: Diagnose | undefined): AccessoryState {
  const x = st?.spindle?.extra;
  return {
    suction: flag(d?.fields["G"]?.[3]),
    autoVacuum: flag(x?.[0]),
    autoBlow: flag(x?.[3]),
    autoBedClean: flag(x?.[4]),
    probeLaser: flag(d?.fields["T"]?.[0]),
  };
}

export type AccessoryKey = keyof AccessoryState;

/** The command that sets one helper. `blowPct`: the fan speed for auto blow (0-100; firmware keeps its last value if omitted). */
export function accessoryCommand(key: AccessoryKey, on: boolean, blowPct?: number): string {
  switch (key) {
    case "suction":
      return on ? "M851" : "M852";
    case "autoVacuum":
      return on ? "M331" : "M332";
    case "autoBlow":
      return on ? `M331.1${blowPct !== undefined ? ` S${Math.round(Math.min(100, Math.max(0, blowPct)))}` : ""}` : "M332.1";
    case "autoBedClean":
      return on ? "M331.2" : "M332.2";
    case "probeLaser":
      return on ? "M494.1" : "M494.2";
  }
}

export const ACCESSORY_LABEL: Record<AccessoryKey, string> = {
  suction: "Suction",
  autoVacuum: "Auto vacuum",
  autoBlow: "Auto blow",
  autoBedClean: "Auto bed clean",
  probeLaser: "Probe laser",
};

export const ACCESSORY_HELP: Record<AccessoryKey, string> = {
  suction: "The dust collector socket, on or off now (M851 / M852)",
  autoVacuum: "Suction comes on with the spindle and goes off with it, for every job until turned off (M331 / M332)",
  autoBlow: "The spindle fan blows chips while the spindle runs, for every job until turned off (M331.1 / M332.1)",
  autoBedClean:
    "When a job completes, the Z1 sweeps the head over the bed with suction on (M486.1), for every job until turned off (M331.2 / M332.2). It moves X and Y at the Z the file ends at, so the file must end with Z up",
  probeLaser: "The wired probe's laser, on until turned off (M494.1 / M494.2)",
};

/** Clean the bed now: Z to the top first (M486.1 moves X and Y at the current Z), then the sweep. */
export const CLEAN_BED_NOW = ["G53 G0 Z-1", "M486.1"] as const;
