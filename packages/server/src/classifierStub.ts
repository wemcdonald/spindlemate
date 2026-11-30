/**
 * Placeholder classifier until `@mc/safety` (built in parallel) replaces it at merge.
 * Fails closed: denylisted commands are blocked, read-only queries are auto, everything else asks.
 */
import { isReadOnlyCommand, type ClassifiedPlan, type SafetyConfig, type SafetySnapshot, type StepInput, type StepVerdict, type Vec3 } from "@mc/protocol";
import type { Classifier } from "./plans.js";

function denylisted(line: string, config: SafetyConfig): string | undefined {
  const t = line.trim().toLowerCase();
  const first = t.split(/\s+/)[0] ?? "";
  return config.denylist.find((d) => {
    const dl = d.toLowerCase();
    return first === dl || t === dl || t.startsWith(`${dl} `);
  });
}

function step(_snap: SafetySnapshot, s: StepInput, config: SafetyConfig): StepVerdict {
  const hits = s.gcode.map((l) => denylisted(l, config)).filter((d): d is string => d !== undefined);
  if (hits.length) return { verdict: "blocked", categories: ["denylisted"], reasons: hits.map((d) => `"${d}" is on the denylist`), predictedEnd: undefined };
  const reads = s.gcode.every((l) => l.trim() === "?" || isReadOnlyCommand(l));
  if (reads) return { verdict: "auto", categories: ["read"], reasons: [], predictedEnd: undefined };
  return { verdict: "confirm", categories: ["unknown"], reasons: ["Placeholder classifier: every non-read step asks first"], predictedEnd: undefined };
}

export const classifierStub: Classifier = {
  plan(snap, steps, config): ClassifiedPlan {
    const v = steps.map((s) => step(snap, s, config));
    return { steps: v, verdict: v.some((x) => x.verdict === "blocked") ? "blocked" : v.some((x) => x.verdict === "confirm") ? "confirm" : "auto" };
  },
  step,
  prompt(s: StepInput, _v: StepVerdict, _start: Vec3 | undefined): string {
    return `${s.description}. Go ahead?`;
  },
};
