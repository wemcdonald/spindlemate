import type { MachineStatus } from "@spindlemate/protocol";

/**
 * Manual tool changes on the Z1 (no ATC), for the Tool menu, the banner and the state band.
 * Pure (unit-tested). The server re-checks everything (server/src/toolChange.ts).
 *
 * `M6 Tn` goes to the change position and waits in state `Tool` until Continue (`M490.2`) or the
 * button on the front of the machine, then measures the tool on the tool setter. T0 is the wired
 * probe and T9999 the 3D (wireless) probe.
 */

export const WIRED_PROBE = 0;
export const PROBE_3D = 9999;

/** "Wired probe (T0)", "3D probe (T9999)", "T3", "no tool (T-1)". */
export function toolName(t: number | undefined): string {
  if (t === undefined) return "unknown tool";
  if (t === WIRED_PROBE) return "wired probe (T0)";
  if (t === PROBE_3D) return "3D probe (T9999)";
  if (t === 8888) return "laser (T8888)";
  if (t < 0) return "no tool (T-1)";
  return `T${t}`;
}

/** Same, capitalised for the start of a sentence or a button. */
export function ToolName(t: number | undefined): string {
  const n = toolName(t);
  return n.charAt(0).toUpperCase() + n.slice(1);
}

export function isValidTool(t: number): boolean {
  return Number.isInteger(t) && ((t >= 0 && t <= 99) || t === PROBE_3D);
}

/** The tool the machine waits for at a manual tool change; undefined when it isn't waiting. */
export function waitingFor(status: MachineStatus | undefined): number | undefined {
  if (status?.state !== "Tool") return undefined;
  const t = status.tool?.extra[0];
  return t !== undefined && t >= 0 ? t : undefined;
}

/** The active tool: live status first (it changes during a tool change), then the last M498 read. */
export function activeTool(status: MachineStatus | undefined, read: number | undefined): number | undefined {
  return status?.tool?.number ?? read;
}

export interface ToolBlockInput {
  status: MachineStatus | undefined;
  homed: boolean | undefined;
  jobActive: boolean;
  /** why machine motion is off right now (read-only, stale link, plan running), from useMotionBlock */
  motionBlock: string | undefined;
}

/** Why "change tool" / "measure" can't run now, or undefined when they can. */
export function toolActionBlock(i: ToolBlockInput): string | undefined {
  if (i.motionBlock) return i.motionBlock;
  if (i.jobActive) return "A job is active: its tool changes come from the file";
  const st = i.status?.state;
  if (st === undefined) return "No machine status yet";
  if (st === "Tool") return undefined; // the menu shows Continue instead
  if (st !== "Idle") return `The machine must be Idle (it is ${st})`;
  if (i.homed !== true) return "Home the machine first: tool changes measure the tool on the tool setter";
  return undefined;
}

/** Why changing to `tool` can't run, including "already in the spindle". */
export function changeBlock(tool: number, active: number | undefined, i: ToolBlockInput): string | undefined {
  if (!isValidTool(tool)) return "Tool must be T0 (wired probe), T1 to T99, or T9999 (3D probe)";
  if (tool === active) return `${ToolName(tool)} is already in the spindle (M6 would do nothing): use Measure`;
  return toolActionBlock(i);
}

/** What happens when you change to `tool`, in plain words. */
export function changeExplain(tool: number): string {
  const what = tool === PROBE_3D ? "the 3D probe" : tool === WIRED_PROBE ? "the wired probe" : `T${tool}`;
  const base = `Z goes up, the machine moves to the change position and waits. Put ${what} in the spindle, then press Continue (or the button on the front). It then measures it on the tool setter.`;
  if (tool === PROBE_3D) return `${base} It's wireless: charge it and switch it on, or the signal check at the end stops with alarm 12.`;
  if (tool === WIRED_PROBE) return `${base} Plug in its cable first.`;
  return base;
}

/** Quick picks for the Change menu: the probes, then the loaded file's tools, without duplicates. */
export function quickPicks(fileTools: readonly number[]): number[] {
  const out: number[] = [WIRED_PROBE, PROBE_3D];
  for (const t of fileTools) if (isValidTool(t) && !out.includes(t)) out.push(t);
  return out;
}
