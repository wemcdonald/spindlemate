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
  /^config-get\s+\S+(\s+\S+)?$/,
  /^pwd$/,
  /^mem$/,
];

export function isReadOnlyCommand(line: string): boolean {
  const t = line.trim();
  return READONLY_COMMANDS.some((r) => r.test(t));
}
