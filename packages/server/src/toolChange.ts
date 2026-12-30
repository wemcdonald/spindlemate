import type { MachineStatus } from "@spindlemate/protocol";

/**
 * Manual tool changes on the Z1 (no ATC). Firmware facts (MakeraZ1Firmware ATCHandler.cpp, see
 * research/tool-state.md):
 *  - `M6 Tn` moves Z up and goes to the change position, marks the spindle empty (T-1), then waits
 *    in state `Tool` until `M490.2` or a short press of the button on the front of the machine.
 *    Then it measures the new tool on the tool setter and registers it as Tn.
 *  - `M6 Tn` does nothing when Tn is already the active tool; `M491` measures the active tool again.
 *  - T0 is the wired probe and T9999 the 3D (wireless) probe: both are measured in probe mode and
 *    end with the probe signal check (`M492.3`).
 *  - `resume` and the realtime `~` do NOT end the tool wait (Player::resume_command answers
 *    "Not suspended"), so the controller's Continue sends `M490.2`.
 */

export const WIRED_PROBE = 0;
export const PROBE_3D = 9999;

export interface ToolContext {
  status: MachineStatus | undefined;
  homed: boolean | undefined;
  /** a job is uploading, running, paused or at a tool change */
  jobActive: boolean;
}

export function isValidTool(t: number): boolean {
  return Number.isInteger(t) && ((t >= 0 && t <= 99) || t === PROBE_3D);
}

function needIdleAndHomed(c: ToolContext, what: string): void {
  if (c.jobActive) throw new Error(`A job is active: ${what} isn't available until it ends (tool changes inside a job come from the file)`);
  const state = c.status?.state;
  if (state === undefined) throw new Error("No machine status yet");
  if (state !== "Idle") throw new Error(`The machine must be Idle to ${what} (it is ${state})`);
  if (c.homed !== true) throw new Error(`Home the machine first: ${what} moves to the tool setter, which needs the machine homed`);
}

/** "T3", "the 3D probe (T9999)": a tool inside a sentence. */
export function toolWords(t: number | undefined): string {
  if (t === undefined || t < 0) return "the next tool";
  if (t === 0) return "the wired probe (T0)";
  if (t === PROBE_3D) return "the 3D probe (T9999)";
  if (t === 8888) return "the laser (T8888)";
  return `T${t}`;
}

/**
 * The tool a program asks for before it cuts or probes anything: its first `M6 Tn`. Undefined when
 * it moves at feed (or touches) first, since what it does then happens with the tool already in.
 */
export function firstToolChange(lines: Iterable<string>): number | undefined {
  for (const raw of lines) {
    const line = raw.replace(/\([^)]*\)/g, " ").replace(/;.*$/, "").toUpperCase();
    // the firmware acts on an M6 only with a T on its line
    const t = /T\s*(\d+)/.exec(line)?.[1];
    if (t !== undefined && /M\s*0*6(?![\d.])/.test(line)) return Number(t);
    if (/G\s*0*(?:[123]|38\.[2-5])(?![\d.])/.test(line)) return undefined;
  }
  return undefined;
}

/** The line that changes to tool `tool`, or an Error saying why not. */
export function toolChangeLine(tool: number, c: ToolContext): string {
  if (!isValidTool(tool)) throw new Error("Tool must be T0 (wired probe), T1 to T99, or T9999 (3D probe)");
  needIdleAndHomed(c, "change tools");
  if (c.status?.tool?.number === tool) {
    throw new Error(`T${tool} is already in the spindle, so M6 T${tool} would do nothing. Use "Measure" to measure it again.`);
  }
  return `M6 T${tool}`;
}

/** The line that measures the active tool on the tool setter again. */
export function toolMeasureLine(c: ToolContext): string {
  needIdleAndHomed(c, "measure the tool");
  const t = c.status?.tool?.number;
  if (t === undefined || t < 0) throw new Error("No tool is registered (T-1): change to a tool first");
  return "M491";
}

/** The line that ends the machine's tool-change wait (same as the front button). */
export function toolContinueLine(c: ToolContext): string {
  const state = c.status?.state;
  if (state !== "Tool") throw new Error(`The machine isn't waiting for a tool change (it is ${state ?? "unknown"})`);
  return "M490.2";
}
