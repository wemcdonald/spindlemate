import type { RiskCategory, StepInput, StepVerdict } from "@spindlemate/protocol";

/**
 * "Earned trust", layer 2: is a new plan a clean repeat of one Will already approved and that ran
 * without trouble? The copilot only ever *claims* a repeat (`repeatOf`); this decides, from the
 * G-code alone. A verified repeat may skip the per-step confirms its original also had; it never
 * changes a blocked verdict, and some categories always ask.
 */

/** Categories a clean repeat may stop asking about. Spindle, cuts, tool changes, offset writes and homing always ask. */
export const REPEATABLE: ReadonlySet<RiskCategory> = new Set<RiskCategory>(["z_down", "xy_below_clearance", "probe", "uncertain_position", "a_rotation"]);

export interface RepeatTolerance {
  /** X / Y words may differ by this much (mm). */
  xy: number;
  /** Z words may differ by this much (mm). */
  z: number;
}

export const DEFAULT_REPEAT_TOLERANCE: RepeatTolerance = { xy: 2, z: 0.5 };

export interface PreviousStep {
  gcode: string[];
  verdict: StepVerdict;
  status: string;
}

export type RepeatResult =
  | { ok: true; /** per new step: may it skip its confirm? */ trusted: boolean[]; /** what differs, for the card ("X +0.50") */ changes: string[] }
  | { ok: false; reason: string };

interface Word {
  letter: string;
  value: number | undefined;
  raw: string;
}

/** Split a G-code line into words (comments dropped). Non-G-code lines become one raw word. */
function words(line: string): Word[] {
  const code = line.replace(/\(.*?\)/g, "").replace(/;.*$/, "").trim().toUpperCase();
  if (!/^[A-Z][-+.\d]/.test(code)) return [{ letter: "#", value: undefined, raw: code }];
  const out: Word[] = [];
  for (const m of code.matchAll(/([A-Z])\s*([-+]?\d*\.?\d+)/g)) out.push({ letter: m[1]!, value: Number(m[2]), raw: m[0] });
  return out;
}

const fmt = (v: number) => `${v >= 0 ? "+" : ""}${v.toFixed(2)}`;

/**
 * Compare a new plan's steps with a previous plan's. Same number of steps and lines; each line has
 * the same words in the same order; X/Y and Z values within tolerance, F no faster, every other word
 * (G, M, S, T, P…) exactly equal; A free (turning the stock is the point of most repeats).
 */
export function matchRepeat(prev: PreviousStep[], next: (StepInput & { verdict: StepVerdict })[], tol: RepeatTolerance = DEFAULT_REPEAT_TOLERANCE): RepeatResult {
  if (prev.length !== next.length) return { ok: false, reason: `it has ${next.length} steps; the earlier plan had ${prev.length}` };
  const changes: string[] = [];
  const trusted: boolean[] = [];
  for (let i = 0; i < next.length; i++) {
    const a = prev[i]!;
    const b = next[i]!;
    const n = i + 1;
    if (a.status !== "done") return { ok: false, reason: `step ${n} of the earlier plan didn't finish (${a.status})` };
    const la = a.gcode.map((l) => l.trim()).filter(Boolean);
    const lb = b.gcode.map((l) => l.trim()).filter(Boolean);
    if (la.length !== lb.length) return { ok: false, reason: `step ${n} has ${lb.length} lines; it had ${la.length}` };
    for (let j = 0; j < lb.length; j++) {
      const wa = words(la[j]!);
      const wb = words(lb[j]!);
      if (wa.length !== wb.length || wa.some((w, k) => w.letter !== wb[k]!.letter)) return { ok: false, reason: `step ${n} line ${j + 1} changed shape: "${lb[j]}" vs "${la[j]}"` };
      for (let k = 0; k < wb.length; k++) {
        const x = wa[k]!;
        const y = wb[k]!;
        if (x.letter === "#") {
          if (x.raw !== y.raw) return { ok: false, reason: `step ${n} changed: "${lb[j]}" vs "${la[j]}"` };
          continue;
        }
        const d = (y.value ?? 0) - (x.value ?? 0);
        if (d === 0 || x.letter === "A") continue;
        if (x.letter === "X" || x.letter === "Y") {
          if (Math.abs(d) > tol.xy) return { ok: false, reason: `step ${n} moves ${x.letter} ${Math.abs(d).toFixed(2)} mm further than before (more than ${tol.xy})` };
          changes.push(`${x.letter} ${fmt(d)}`);
        } else if (x.letter === "Z") {
          if (Math.abs(d) > tol.z) return { ok: false, reason: `step ${n} changes Z by ${Math.abs(d).toFixed(2)} mm (more than ${tol.z})` };
          changes.push(`Z ${fmt(d)}`);
        } else if (x.letter === "F") {
          if (d > 0) return { ok: false, reason: `step ${n} is faster than before (F${y.value} vs F${x.value})` };
          changes.push(`F${y.value}`);
        } else {
          return { ok: false, reason: `step ${n} changed ${x.raw} to ${y.raw}` };
        }
      }
    }
    // Trust only a confirm the original also had, for the same reasons, and only repeatable ones.
    const same = b.verdict.categories.every((c) => a.verdict.categories.includes(c));
    const askable = b.verdict.categories.filter((c) => !["read", "z_up", "xy_at_clearance"].includes(c));
    trusted.push(b.verdict.verdict === "confirm" && same && askable.every((c) => REPEATABLE.has(c)));
  }
  return { ok: true, trusted, changes: [...new Set(changes)] };
}
