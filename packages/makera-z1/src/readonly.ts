/**
 * Read-only allowlist. When the server runs in read-only mode, only these may reach
 * the machine. Everything else (motion, G/M codes, job control, config writes,
 * clock set, hold/resume/reset) is refused before it hits the wire.
 */

/** Realtime bytes permitted in read-only mode: only the status query. */
export const READONLY_REALTIME = new Set<number>([0x3f /* ? */]);

const READONLY_COMMANDS: RegExp[] = [
  /^version$/,
  /^model$/,
  /^sn-get$/,
  /^ftype$/,
  /^diagnose$/,
  /^progress$/,
  /^ls(\s+-[es])*(\s+\S+)?$/,
  /^md5sum\s+\S+(\s+-e)?$/,
  // `cat file [limit] [-e]`: fopen(..., "r") and print (SimpleShell.cpp cat_command). Not `-d`
  // (it sleeps the shell first, to give an upload time to start).
  /^cat\s+\S+(\s+\d+)?(\s+-e)?$/,
  /^config-get\s+\S+(\s+\S+)?$/,
  /^pwd$/,
  // Pure reads per MakeraZ1Firmware: `$#` SimpleShell.cpp:1414 (prints offsets), `get wcs`
  // (same, verbose), `$G` (prints modal state), M114.x Robot.cpp:417 (prints position),
  // M119 Endstops.cpp:1417 / ZProbe.cpp:~496 (prints pin states).
  /^\$#$/,
  /^\$G$/,
  /^get\s+wcs$/,
  /^M114(\.[1-5])?$/i,
  /^M119$/i,
  /^mem$/,
  // M498 / M498.1 print the EEPROM tool table (TOOL, TLO, TOOLMZ, REFMZ, G54): ATCHandler.cpp:2744-2750.
  // NOT M498.2, which erases the EEPROM data. M492.3 is not a read: it halts the machine on failure.
  /^M498(\.1)?$/i,
  // M375.1 prints the auto-leveling grid (CartGridStrategy.cpp print_bed_level). Not M375, which loads one.
  /^M375\.1$/i,
];

export function isReadOnlyCommand(line: string): boolean {
  const t = line.trim();
  return READONLY_COMMANDS.some((r) => r.test(t));
}
