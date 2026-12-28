/**
 * Which setup and which part model the bed should show, from the run being followed, the open
 * part and the Part tab's "show on bed" pick. Pure.
 */
import type { ModelPlacement, PartManifest, Process, Run, Setup } from "@spindlemate/protocol";

/** The setup of the run's current op, else of the next op that names one. */
export function setupForRun(run: Pick<Run, "cursor"> | undefined, process: Pick<Process, "ops" | "setups"> | undefined): Setup | undefined {
  if (!run?.cursor || !process) return undefined;
  const i = process.ops.findIndex((o) => o.id === run.cursor?.opId);
  if (i < 0) return undefined;
  for (let j = i; j < process.ops.length; j++) {
    const sid = process.ops[j]!.setupId;
    if (sid !== undefined) return process.setups.find((s) => s.id === sid);
  }
  return undefined;
}

export interface ModelChoice {
  partId: string;
  placement: ModelPlacement;
  why: string;
}

const atWorkZero = (file: string): ModelPlacement => ({ file, units: "mm", transform: { translate: { x: 0, y: 0, z: 0 }, rotateDeg: { x: 0, y: 0, z: 0 }, origin: "wcs" } });

/**
 * The model to draw: the Part tab pick (if any) wins; else the setup's model; else the part's
 * default model. A picked file that's the setup's or the part's model keeps that placement;
 * otherwise it sits at the work zero untransformed.
 */
export function chooseModel(
  partId: string | undefined,
  manifest: Pick<PartManifest, "model"> | undefined,
  setup: Pick<Setup, "model" | "name"> | undefined,
  pick: { partId: string; file: string | undefined } | undefined,
): ModelChoice | undefined {
  if (partId === undefined) return undefined;
  const known = [setup?.model, manifest?.model].filter((m): m is ModelPlacement => m !== undefined);
  if (pick && pick.partId === partId) {
    if (pick.file === undefined) return undefined;
    const placed = known.find((m) => m.file === pick.file);
    return { partId, placement: placed ?? atWorkZero(pick.file), why: placed ? "picked in the Part tab" : "picked in the Part tab (no placement: at the work zero)" };
  }
  if (setup?.model) return { partId, placement: setup.model, why: `${setup.name}'s model` };
  if (manifest?.model) return { partId, placement: manifest.model, why: "the part's default model" };
  return undefined;
}
