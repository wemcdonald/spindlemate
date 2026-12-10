export type AlarmRecovery = "unlock" | "reset" | "power-cycle";

export interface AlarmInfo {
  code: number;
  meaning: string;
  recovery: AlarmRecovery;
}

/**
 * The status `H:` field: the firmware's halt reason (MakeraZ1Firmware libs/Kernel.h `HALT_REASON`,
 * sent by Kernel.cpp as `|H:%d`). Kernel.h groups the codes by recovery: 1-15 need no reset, 21-26
 * need a reset, 41 needs the power switched off and on. Where a code is raised is noted when it
 * explains the meaning (ATCHandler.cpp M492 for 7, 8 and 12; MainButton.cpp for 11).
 */
const TABLE: Record<number, [string, AlarmRecovery]> = {
  1: ["Halted by hand", "unlock"], // MANUAL
  2: ["Homing failed", "unlock"], // HOME_FAIL
  3: ["Probing failed", "unlock"], // PROBE_FAIL
  4: ["Tool length calibration failed", "unlock"], // CALIBRATE_FAIL
  5: ["Tool changer homing failed", "unlock"], // ATC_HOME_FAIL
  6: ["Invalid tool number", "unlock"], // ATC_TOOL_INVALID
  7: ["No tool where one was expected", "unlock"], // ATC_NO_TOOL: M492.0/.1 found no tool
  8: ["A tool where none was expected", "unlock"], // ATC_HAS_TOOL: M492.2 found a tool
  9: ["Spindle too hot", "unlock"], // SPINDLE_OVERHEATED
  10: ["Soft limit reached", "unlock"], // SOFT_LIMIT
  11: ["Cover opened", "unlock"], // COVER_OPEN
  12: ["Probe not responding: charge it or set it up", "unlock"], // PROBE_INVALID: M492.3
  13: ["Emergency stop pressed", "unlock"], // E_STOP
  14: ["Power supply too hot", "unlock"], // POWER_OVERHEATED
  15: ["Not homed", "unlock"], // NON_HOME
  21: ["Hard limit switch hit", "reset"], // HARD_LIMIT
  22: ["X motor error", "reset"], // MOTOR_ERROR_X
  23: ["Y motor error", "reset"], // MOTOR_ERROR_Y
  24: ["Z motor error", "reset"], // MOTOR_ERROR_Z
  25: ["Spindle stalled", "reset"], // SPINDLE_STALL
  26: ["SD card error", "reset"], // SD_ERROR
  41: ["Spindle alarm", "power-cycle"], // SPINDLE_ALARM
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
