import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Op, Process, Setup, WcsSlot } from "@spindlemate/protocol";
import { parseProcessYaml, ProcessError, processToYaml, routineIssues, stepWhere, validateProcess, type ProcessIssue } from "./process.js";
import { safeRepoPath } from "./parts.js";
import type { Projects } from "./index.js";

export type ProcessEditor = "ui" | "copilot" | "mcp";

/**
 * Save a Part's process, from the Steps editor or the copilot. It writes process.yaml (creating it
 * when the Part has none yet, e.g. a repo imported without one) and commits it on the controller
 * branch, which makes a new process version; runs on an older version keep theirs until Will
 * adopts the new one. Everything is checked first, so nothing is written or committed for a
 * process that wouldn't load.
 */
export async function saveProcessChecked(p: Projects, proc: Process, by: ProcessEditor): Promise<Process> {
  const partId = proc.partId;
  const routines = routineIssues(proc);
  if (routines.length) throw ProcessError.of(routines);
  if (!partId) {
    validateProcess(proc);
    return p.processes.record(proc, { commit: undefined, files: {} }).process;
  }
  if (!p.parts.exists(partId)) throw new Error(`There's no Part ${partId} to save this process into.`);
  let yaml: string;
  try {
    yaml = processToYaml(proc);
  } catch (e) {
    throw ProcessError.of([{ where: "Process", opId: undefined, setupId: undefined, field: undefined, text: `It couldn't be written out (${(e as Error).message}).` }]);
  }
  parseProcessYaml(yaml, partId); // plain-words problems, with the step each is in
  // A cut runs its file as committed in the Part, so the file must be in the repo at HEAD.
  const missing: ProcessIssue[] = [];
  for (const [i, op] of proc.ops.entries()) {
    if (op.kind !== "cut") continue;
    try {
      const text = (await p.parts.readAt(partId, "HEAD", op.file)).toString("utf8");
      // the file must cut in its setup's work origin: a run selects the setup's, and the file's own select would override it
      const setup = proc.setups.find((s) => s.id === op.setupId);
      const used = fileWorkOrigins(text);
      const other = setup ? used.filter((w) => w !== setup.wcs) : [];
      if (setup && other.length)
        missing.push({
          where: stepWhere(i, op.id, op.title),
          opId: op.id,
          setupId: op.setupId,
          field: "file",
          text: `"${op.file}" cuts in ${other.join(", ")}, but its setup (${setup.name}) zeroes ${setup.wcs}. Change the setup's work origin to ${other[0]}, or change the file to select ${setup.wcs}.`,
        });
    } catch {
      missing.push({
        where: stepWhere(i, op.id, op.title),
        opId: op.id,
        setupId: op.setupId,
        field: "file",
        text: `The G-code file "${op.file}" isn't in the Part (or isn't committed yet). Pick one of the Part's G-code files.`,
      });
    }
  }
  if (missing.length) throw ProcessError.of(missing);
  // process.yaml may live in a folder that doesn't exist yet (part.yaml `process:`)
  const rel = safeRepoPath(p.parts.manifest(partId).process ?? "process.yaml");
  mkdirSync(dirname(join(p.parts.path(partId), rel)), { recursive: true });
  return p.parts.saveProcess(proc, by);
}

/** The work origins (G54-G59) a G-code file selects, comments left out. */
export function fileWorkOrigins(text: string): WcsSlot[] {
  const code = text.replace(/\([^)\n]*\)/g, "").replace(/;[^\n]*/g, "");
  return [...new Set(code.match(/\bG5[4-9](?![.\d])/gi)?.map((w) => w.toUpperCase() as WcsSlot) ?? [])];
}

// ---------------------------------------------------------------------------
// Copilot edits: a patch on the saved process (same shape as the draft patch)
// ---------------------------------------------------------------------------

export interface ProcessPatch {
  name?: string | undefined;
  steps?: { id: string; set?: Record<string, unknown> | undefined; remove?: boolean | undefined }[] | undefined;
  add?: { after?: string | undefined; op: Record<string, unknown> }[] | undefined;
  order?: string[] | undefined;
  setups?: { id: string; name?: string | undefined; wcs?: WcsSlot | undefined; clearanceZ?: number | undefined }[] | undefined;
}

/** Apply a patch to a copy of the process. Throws plain-words errors (step and setup ids listed). */
export function patchProcess(proc: Process, patch: ProcessPatch): Process {
  let ops: Op[] = proc.ops.map((o) => ({ ...o }));
  const byId = (id: string): number => {
    const i = ops.findIndex((o) => o.id === id);
    if (i < 0) throw new Error(`There is no step ${id} in the process. Step ids: ${ops.map((o) => o.id).join(", ")}.`);
    return i;
  };
  for (const s of patch.steps ?? []) {
    const i = byId(s.id);
    if (s.remove) {
      ops = ops.filter((_, k) => k !== i);
      continue;
    }
    const op = ops[i]!;
    if (s.set) {
      if ("id" in s.set && s.set["id"] !== op.id) throw new Error(`A step's id can't change (${op.id}). Remove it and add a new one instead.`);
      if ("kind" in s.set && s.set["kind"] !== op.kind) throw new Error(`A step's kind can't change (${op.id} is ${op.kind}). Remove it and add a new one instead.`);
      ops[i] = { ...op, ...s.set } as Op;
    }
  }
  for (const a of patch.add ?? []) {
    // The lists a step can leave out (as in process.yaml) start empty, so later checks can read them.
    const raw = a.op;
    const lists: Record<string, unknown> = { requires: raw["requires"] ?? [], passIf: raw["passIf"] ?? [] };
    if (raw["kind"] === "probe") lists["outputs"] = raw["outputs"] ?? {};
    if (raw["kind"] === "cut") lists["expect"] = raw["expect"] ?? [];
    const op = { ...raw, ...lists } as unknown as Op;
    if (typeof op.id !== "string" || !op.id) throw new Error("A new step needs an id.");
    if (ops.some((o) => o.id === op.id)) throw new Error(`There is already a step ${op.id}; pick a new id.`);
    const at = a.after === undefined ? 0 : byId(a.after) + 1;
    ops.splice(at, 0, op);
  }
  if (patch.order) {
    const ids = ops.map((o) => o.id);
    if (patch.order.length !== ids.length || ids.some((id) => !patch.order!.includes(id))) throw new Error(`order must list every step id once: ${ids.join(", ")}.`);
    ops = patch.order.map((id) => ops[byId(id)]!);
  }
  let setups: Setup[] = proc.setups;
  if (patch.setups) {
    for (const c of patch.setups) if (!proc.setups.some((s) => s.id === c.id)) throw new Error(`There is no setup ${c.id}. Setups: ${proc.setups.map((s) => s.id).join(", ")}.`);
    setups = proc.setups.map((s) => {
      const c = patch.setups!.find((x) => x.id === s.id);
      return c ? { ...s, ...(c.name !== undefined ? { name: c.name } : {}), ...(c.wcs !== undefined ? { wcs: c.wcs } : {}), ...(c.clearanceZ !== undefined ? { clearanceZ: c.clearanceZ } : {}) } : s;
    });
  }
  return { ...proc, name: patch.name ?? proc.name, ops, setups };
}
