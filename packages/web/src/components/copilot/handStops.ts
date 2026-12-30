import { parseLine } from "@spindlemate/gcode";
import type { PlanStep } from "@spindlemate/protocol";
import { toolName } from "../../tools.ts";

/**
 * Where a plan stops for hands after Run, by step index: a tool change (`M6 Tn`: the machine waits
 * for the tool, then measures it) or a program stop (M0, M1). Each says what to do ("fit T1").
 * `tool` is the one in the spindle now: M6 for that one does nothing. Steps already done are left out.
 */
export function handStops(steps: readonly PlanStep[], tool: number | undefined): Map<number, string> {
  const out = new Map<number, string>();
  let active = tool;
  for (const step of steps) {
    for (const line of step.gcode) {
      const p = parseLine(line);
      if (p.kind !== "gcode") continue;
      const m = p.words.filter((w) => w.letter === "M").map((w) => w.value);
      const t = p.words.find((w) => w.letter === "T")?.value;
      if (m.includes(6) && t !== undefined) {
        if (t !== active) add(out, step, `fit the ${toolName(t)}`.replace("the T", "T"));
        active = t;
      } else if (m.includes(493.2) && t !== undefined) active = t;
      else if (m.includes(0) || m.includes(1)) add(out, step, "check and press Continue");
    }
  }
  return out;
}

function add(out: Map<number, string>, step: PlanStep, what: string): void {
  if (step.status === "done" || step.status === "skipped") return;
  const had = out.get(step.index);
  out.set(step.index, had === undefined ? what : `${had}, then ${what}`);
}

/** "the machine stops for you to fit the 3D probe (T9999) (step 3), then to fit T1 (step 6)." */
export function stopsText(stops: ReadonlyMap<number, string>): string {
  return `the machine stops for you to ${[...stops].map(([i, what]) => `${what} (step ${i + 1})`).join(", then to ")}.`;
}
