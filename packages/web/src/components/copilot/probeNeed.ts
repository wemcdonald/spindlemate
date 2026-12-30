import { parseLine } from "@spindlemate/gcode";
import { parseLevelingCommand, type PlanStep, type ProbeState } from "@spindlemate/protocol";

export interface ProbeNeed {
  ok: boolean;
  /** The step (0-based) that puts the probe in, when the plan does that itself. */
  loadedBy: number | undefined;
  why: string | undefined;
  /** The probe failed its signal check, and the settings let it probe anyway. */
  failedCheckAllowed: boolean;
}

/** The tool a line makes active: `M6 Tn` or `M493.2 Tn` (the same two the server's safety check follows). */
function toolSetBy(line: string): number | undefined {
  const p = parseLine(line);
  if (p.kind !== "gcode") return undefined;
  const t = p.words.find((w) => w.letter === "T")?.value;
  if (t === undefined || !Number.isInteger(t)) return undefined;
  const changes = p.words.some((w) => w.letter === "M" && [60, 4932].includes(Math.round(w.value * 10)));
  return changes ? t : undefined;
}

const touches = (line: string): boolean => {
  const p = parseLine(line);
  return p.kind === "gcode" && p.words.some((w) => w.letter === "G" && Math.floor(w.value) === 38);
};

/**
 * Whether the probe will be in when the plan's next probing step runs: the tool in the spindle now,
 * followed through the tool changes the plan makes before that step. Undefined when no step left to
 * run probes. This only answers for the machine as it is now; the server checks every step again
 * right before it runs. `requireCheck` is Settings → Safety → "Block probing after a failed probe
 * check": off, a probe that failed its signal check may still probe.
 */
export function probeNeed(steps: readonly PlanStep[], tool: number | undefined, probe: ProbeState, requireCheck: boolean): ProbeNeed | undefined {
  let active = tool;
  let { registered, alive } = probe;
  let loadedBy: number | undefined;
  for (const step of steps) {
    if (step.status === "done" || step.status === "skipped") continue;
    const probes = step.verdict.categories.includes("probe");
    for (const line of step.gcode) {
      // Auto-leveling (M495) asks for the probe itself when a cutter is in.
      const next = parseLevelingCommand(line) && !registered ? 0 : toolSetBy(line);
      if (next !== undefined && next !== active) {
        active = next;
        registered = next === 0 || next === 9999;
        alive = undefined; // a newly loaded probe hasn't been checked
        loadedBy = registered ? step.index : undefined;
      }
      if (probes && touches(line)) break;
    }
    if (!probes) continue;
    const failed = registered && alive === false;
    const ok = registered && !(failed && requireCheck);
    return { ok, loadedBy, failedCheckAllowed: failed && !requireCheck, why: ok ? undefined : registered ? "probe signal check failed" : `T${active ?? "?"} in spindle, probe T9999 needed` };
  }
  return undefined;
}
