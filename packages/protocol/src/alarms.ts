export type AlarmRecovery = "unlock" | "reset" | "power-cycle";

export interface AlarmInfo {
  code: number;
  meaning: string;
  recovery: AlarmRecovery;
}

/** From Carvera Community Controller alarm table (H: field). Verify per Z1 firmware. */
const TABLE: Record<number, [string, AlarmRecovery]> = {
  1: ["Manual halt", "unlock"],
  2: ["Homing failed", "unlock"],
  3: ["Probe failed", "unlock"],
  4: ["Calibration failed", "unlock"],
  5: ["Tool change: ATC home failed", "unlock"],
  6: ["Tool change: invalid tool", "unlock"],
  7: ["Tool change: drop tool failed", "unlock"],
  8: ["Tool change: position error", "unlock"],
  9: ["Spindle overheated", "unlock"],
  10: ["Soft limit exceeded", "unlock"],
  11: ["Cover opened while running", "unlock"],
  12: ["Wireless probe battery dead", "unlock"],
  13: ["E-stop pressed", "unlock"],
  14: ["Electronics overheated", "unlock"],
  15: ["Machine not homed", "unlock"],
  16: ["Probe crash detected", "unlock"],
  21: ["Hard limit triggered", "reset"],
  22: ["X axis motor error", "reset"],
  23: ["Y axis motor error", "reset"],
  24: ["Z axis motor error", "reset"],
  25: ["Spindle stall", "reset"],
  26: ["SD card read failure", "reset"],
  41: ["Spindle alarm", "power-cycle"],
};

export function alarmInfo(code: number): AlarmInfo {
  const e = TABLE[code];
  return e ? { code, meaning: e[0], recovery: e[1] } : { code, meaning: `Unknown alarm ${code}`, recovery: "reset" };
}

export const RECOVERY_TEXT: Record<AlarmRecovery, string> = {
  unlock: "Fix the cause, then Unlock ($X).",
  reset: "Fix the cause, then Reset the machine.",
  "power-cycle": "Power-cycle the machine.",
};
