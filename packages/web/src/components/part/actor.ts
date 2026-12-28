import type { Op, OpRecord, Run } from "@spindlemate/protocol";

/**
 * Who does a step, as the step rows show it (design: progressive-disclosure.md §5.5, the trust
 * ladder; mockup M2):
 * - **You**: the person does it (checklist, measurement, a yes/no they answer).
 * - **Auto**: the controller runs it once you press Start (a cut).
 * - **Asks first**: the controller works out what to do and waits for your approval (probe moves,
 *   an offset change, an alignment round, a camera check).
 */
export type Actor = "you" | "auto" | "asks";

export const ACTOR_LABEL: Record<Actor, string> = { you: "You", auto: "Auto", asks: "Asks first" };

/** Clean passes in a row after which the trust ladder would offer to stop asking. */
export const TRUST_AT = 3;

export function actorOf(op: Op): Actor {
  switch (op.kind) {
    case "manual":
    case "measure":
      return "you";
    case "check":
      return op.method === "human" ? "you" : "asks";
    case "cut":
      return "auto";
    case "probe":
    case "adjust":
    case "align":
      return "asks";
  }
}

const TERMINAL = new Set<OpRecord["status"]>(["passed", "failed", "overridden", "skipped"]);

/** A record that counts for the ladder: passed with no failed gate and no override note. */
export function isCleanPass(rec: OpRecord): boolean {
  return rec.status === "passed" && rec.gateResults.every((g) => g.ok) && rec.measurements.every((m) => m.ok);
}

/**
 * How many times in a row this step passed cleanly, newest first, across every run of the same
 * process (any version: op ids are stable across edits). Steps still in progress don't count
 * either way; a failure, override or skip ends the streak.
 */
export function cleanStreak(opId: string, processId: string, runs: readonly Run[]): number {
  const recs: { at: number; rec: OpRecord }[] = [];
  for (const run of runs) {
    if (run.processId !== processId) continue;
    for (const piece of run.pieces) {
      for (const rec of piece.ops) {
        if (rec.opId !== opId || !TERMINAL.has(rec.status)) continue;
        recs.push({ at: rec.finishedAt ?? rec.startedAt ?? run.updatedAt, rec });
      }
    }
  }
  recs.sort((a, b) => b.at - a.at);
  let n = 0;
  for (const r of recs) {
    if (!isCleanPass(r.rec)) break;
    n++;
  }
  return n;
}

export interface ActorInfo {
  actor: Actor;
  /** Clean passes in a row (0 when none or not relevant). */
  streak: number;
  /** Chip text: "You", "Auto ✓3", "Asks first", "Asks first ✓4". */
  label: string;
  /** Tooltip in plain words. */
  title: string;
}

export function actorInfo(op: Op, streak = 0): ActorInfo {
  const actor = actorOf(op);
  const times = `${streak} time${streak === 1 ? "" : "s"}`;
  switch (actor) {
    case "you":
      return { actor, streak: 0, label: ACTOR_LABEL.you, title: youTitle(op) };
    case "auto":
      return {
        actor,
        streak,
        label: streak > 0 ? `Auto ✓${streak}` : ACTOR_LABEL.auto,
        title: `The controller runs this once you press Start.${streak > 0 ? ` It has passed cleanly ${times} in a row.` : ""}`,
      };
    case "asks":
      // TODO(trust ladder): once the run engine can stop asking for a step (per step, revocable),
      // a step trusted that way becomes "Auto ✓N". Today every probe / offset change still asks.
      return {
        actor,
        streak,
        label: streak >= TRUST_AT ? `Asks first ✓${streak}` : ACTOR_LABEL.asks,
        title:
          `${asksTitle(op)}${streak > 0 ? ` It has passed cleanly ${times} in a row.` : ""}` +
          (streak >= TRUST_AT ? " Letting a trusted step go ahead without asking isn't built yet." : ""),
      };
  }
}

function youTitle(op: Op): string {
  switch (op.kind) {
    case "measure":
      return "You measure and type the values; the controller checks them against the tolerance.";
    case "check":
      return "You answer yes or no before the run goes on.";
    default:
      return "You do this by hand and tick it off.";
  }
}

function asksTitle(op: Op): string {
  switch (op.kind) {
    case "probe":
      return "The controller shows the probe moves and waits for Start before it touches anything.";
    case "adjust":
      return "The controller works out the offset change and waits for you to approve it.";
    case "align":
      return "Each round the controller measures and tells you what to nudge; you say when it's true.";
    case "check":
      return "The controller looks with the camera and asks you to confirm.";
    default:
      return "The controller asks before it goes ahead.";
  }
}

/** Off-machine work (the "bench" lane): a checklist step that isn't in any setup. */
export function isBenchOp(op: Op): boolean {
  return op.kind === "manual" && op.setupId === undefined;
}
