/**
 * Probing G-code (a probe-only file, or probe lines typed in MDI) -> an inline plan for a ProbeOp.
 *
 * Each motion line becomes a step (modal-only lines like `G90 G21` ride along with the next one),
 * G38.x lines capture the probe contact, and `G10 L20 Pn` (n ≠ 0) becomes "select the WCS on its
 * own step, then G10 L20 P0" (the Z1 adds to a WCS that is not active; see routines.ts). The plan
 * starts with the same probe-registration requirement step as the built-in routines. The safety
 * classifier still decides every step when it runs (probe steps ask; out-of-travel is blocked).
 */
import type { CaptureSpec, PlanInput, StepInput, WcsSlot } from "@spindlemate/protocol";
import { probeRequirement } from "../routines.js";
import { codeOf, commentOf, fmt, signed, WCS_SLOTS } from "./gcodeText.js";

const MAX_STEPS = 40;

interface Built {
  step: StepInput;
  /** Plain moves can be merged when the plan is too long. */
  mergeable: boolean;
}

function axisWords(code: string): Partial<Record<"X" | "Y" | "Z" | "A", number>> {
  const out: Partial<Record<"X" | "Y" | "Z" | "A", number>> = {};
  for (const m of code.toUpperCase().matchAll(/\b([XYZA])\s*([-+]?\d*\.?\d+)/g)) out[m[1] as "X"] = Number(m[2]);
  return out;
}

function wordsText(w: Partial<Record<string, number>>): string {
  return Object.entries(w)
    .map(([k, v]) => `${k}${signed(v!)}`)
    .join(" ");
}

export interface ProbeLinesResult {
  plan: PlanInput;
  /** WCS slots the plan zeroes. */
  zeroes: WcsSlot[];
  captures: string[];
}

/**
 * Convert probing lines to a plan. `start` is the WCS assumed active when the plan starts (the
 * setup's slot). Returns undefined when nothing in the lines probes.
 */
export function probeLinesToPlan(lines: string[], o: { title: string; summary: string; start: WcsSlot }): ProbeLinesResult | undefined {
  const built: Built[] = [];
  let pending: string[] = [];
  let pendingNote: string | undefined;
  let relative = false;
  let machine = false;
  let active: WcsSlot = o.start;
  let selectedHere = false;
  const zeroes: WcsSlot[] = [];
  const captures: string[] = [];
  const names = new Map<string, number>();
  const capName = (axis: "x" | "y" | "z") => {
    const k = `probe_${axis}`;
    const n = (names.get(k) ?? 0) + 1;
    names.set(k, n);
    return n === 1 ? k : `${k}_${n}`;
  };
  const push = (b: Built) => {
    if (pending.length) b.step.gcode = [...pending, ...b.step.gcode];
    if (pendingNote && !b.step.description.includes(pendingNote)) b.step.description = `${pendingNote}: ${b.step.description}`;
    pending = [];
    pendingNote = undefined;
    built.push(b);
  };
  let probes = 0;
  let sawCode = false;
  for (const raw of lines) {
    const code = codeOf(raw);
    const note = commentOf(raw);
    if (!code) {
      // A comment of a few words right before a line describes it (the header above the first code line is the file's description).
      if (sawCode && note && note.split(/\s+/).length >= 3 && !/^@MKR/i.test(note)) pendingNote = note.replace(/^[-=*#\s]+/, "").slice(0, 80);
      continue;
    }
    sawCode = true;
    const up = code.toUpperCase();
    if (/^%$|^O\d+$/.test(up)) continue;
    if (/\bG\s*0*90(?![.\d])/.test(up)) relative = false;
    if (/\bG\s*0*91(?![.\d])/.test(up)) relative = true;
    machine = /\bG\s*0*53(?![.\d])/.test(up);
    const sel = /\bG\s*0*(5[4-9])(?![.\d])/.exec(up);
    const probe = /\bG\s*38\.([2-5])\b/.exec(up);
    const g10 = /\bG\s*0*10(?![.\d])/.test(up) && /\bL\s*20(?![.\d])/.test(up);
    const motion = /\bG\s*0*[0-3](?![.\d])/.test(up) || Object.keys(axisWords(up.replace(/\bG\s*38\.[2-5]\b.*$/, ""))).length > 0;
    const words = axisWords(up.replace(/\b[PLFST]\s*[-+]?\d*\.?\d+/g, ""));
    if (probe) {
      probes++;
      const entries = Object.entries(words).filter(([k]) => k !== "A") as ["X" | "Y" | "Z", number][];
      const main = entries.sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]))[0];
      const axis = (main?.[0] ?? "Z").toLowerCase() as "x" | "y" | "z";
      const name = capName(axis);
      captures.push(name);
      const feed = /\bF\s*([\d.]+)/.exec(up)?.[1];
      const dir = main ? `${main[1] < 0 ? "-" : "+"}${main[0]}` : "Z";
      const capture: CaptureSpec = { kind: "probe", name, axis };
      push({
        step: {
          description: `Probe ${dir} up to ${fmt(Math.abs(main?.[1] ?? 0))} mm${feed ? ` at ${feed} mm/min` : ""} (records ${name})`,
          gcode: [code],
          risk: "high",
          expect: `The probe touches the part along ${dir}`,
          capture,
        },
        mergeable: false,
      });
      continue;
    }
    if (g10) {
      const n = Number(/\bP\s*(\d+)/.exec(up)?.[1] ?? 0);
      const target = n === 0 ? active : WCS_SLOTS[n - 1];
      if (!target) {
        push({ step: { description: `Offset write (${code})`, gcode: [code], risk: "medium" }, mergeable: false });
        continue;
      }
      if (n !== 0 && (target !== active || !selectedHere)) {
        push({ step: { description: `Select ${target} so the zero goes into it (G10 L20 P0 only writes the active WCS)`, gcode: [target], risk: "low" }, mergeable: false });
        active = target;
        selectedHere = true;
      }
      const rest = code.replace(/\bP\s*\d+/i, "P0");
      const w = axisWords(up.replace(/\b[PL]\s*\d+/g, ""));
      if (!zeroes.includes(target)) zeroes.push(target);
      push({
        step: {
          description: `Set ${target} ${wordsText(w)} at the probed point${n !== 0 ? ` (the file wrote ${code.replace(/\s+/g, " ")})` : ""}`,
          gcode: [rest],
          risk: "medium",
          expect: `${target} is zeroed here; the machine does not move`,
        },
        mergeable: false,
      });
      continue;
    }
    if (/\bG\s*0*(10|92)(?![\d])/.test(up)) {
      // G10 L2 / G92 and friends: kept as written; the classifier blocks G10 L2 on the Z1.
      push({ step: { description: `Offset write as the file has it (${code})`, gcode: [code], risk: "high" }, mergeable: false });
      continue;
    }
    if (sel && !motion) {
      active = `G${sel[1]}` as WcsSlot;
      selectedHere = true;
      push({ step: { description: `Select ${active}`, gcode: [code], risk: "low" }, mergeable: false });
      continue;
    }
    if (/\bM\s*0*6(?![.\d])|^T\d+$/.test(up) || /\bM\s*49[1-3]/.test(up)) {
      push({ step: { description: `Tool: ${code}`, gcode: [code], risk: "medium" }, mergeable: false });
      continue;
    }
    if (/^\$#$|^\$G$|^M498(\.1)?$|^M114/.test(up)) {
      push({ step: { description: `Read the offsets (${code})`, gcode: [code], risk: "low" }, mergeable: false });
      continue;
    }
    if (motion && Object.keys(words).length) {
      const frame = machine ? "machine" : relative ? "relative" : "work";
      const zOnly = Object.keys(words).length === 1 && words.Z !== undefined;
      let description: string;
      let risk: StepInput["risk"] = "medium";
      if (zOnly && relative) {
        description = words.Z! > 0 ? `Move up ${fmt(words.Z!)} mm` : `Move down ${fmt(-words.Z!)} mm`;
        risk = words.Z! > 0 ? "low" : "high";
      } else if (zOnly) {
        description = `Move Z to ${signed(words.Z!)} (${frame})`;
        risk = machine && words.Z! >= -5 ? "low" : "high";
      } else description = relative ? `Move ${wordsText(words)} mm (relative)` : `Move to ${wordsText(words)} (${frame})`;
      push({ step: { description, gcode: [code], risk }, mergeable: true });
      continue;
    }
    // Modal-only lines (G90 G21, F…) ride along with the next step.
    pending.push(code);
  }
  if (probes === 0) return undefined;
  if (pending.length && built.length) built[built.length - 1]!.step.gcode.push(...pending);
  // Too long for a plan: merge runs of plain moves.
  let steps = built;
  if (steps.length + 1 > MAX_STEPS) {
    const merged: Built[] = [];
    for (const b of steps) {
      const last = merged[merged.length - 1];
      if (last && last.mergeable && b.mergeable && last.step.gcode.length < 8) {
        last.step = { ...last.step, description: `${last.step.description}; ${b.step.description}`.slice(0, 200), gcode: [...last.step.gcode, ...b.step.gcode], risk: last.step.risk === "high" || b.step.risk === "high" ? "high" : "medium" };
      } else merged.push({ step: { ...b.step }, mergeable: b.mergeable });
    }
    steps = merged;
  }
  if (steps.length + 1 > MAX_STEPS) return undefined;
  return { plan: { title: o.title, summary: o.summary, steps: [probeRequirement(), ...steps.map((b) => b.step)] }, zeroes, captures };
}

/** The whole probe file as a plan. */
export function probeFileToPlan(text: string, o: { title: string; summary: string; start: WcsSlot }): ProbeLinesResult | undefined {
  // Stop at M2/M30 like the controller does.
  const lines: string[] = [];
  for (const l of text.split(/\r?\n/)) {
    if (/\bM\s*0*(2|30)(?![.\d])/i.test(codeOf(l))) break;
    lines.push(l);
  }
  return probeLinesToPlan(lines, o);
}
