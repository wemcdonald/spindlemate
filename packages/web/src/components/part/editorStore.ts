import { create } from "zustand";
import { withStepLabels, type Op, type Process } from "@spindlemate/protocol";
import { useProjectStore } from "../../projectStore.ts";
import { dismissToast, useStore } from "../../store.ts";
import { send } from "../../ws.ts";
import { emptyProcess, localProblems, NO_PROBLEMS, parseServerProblems, problemCount, sameProcess, type Problems } from "./stepModel.ts";

/**
 * The step editor's working copy (Steps and Setups share it, so one Save covers both). Lives
 * outside React so switching sections, or closing the drawer, keeps unsaved edits.
 *
 * Save sends `processSave`; the server answers with a `process` broadcast (saved) or a
 * "Process not saved" notification whose lines name the step each problem is in.
 */

interface Saving {
  /** The saved process object before we sent (any new object for this id means it saved). */
  prev: Process | undefined;
  afterToast: number;
  at: number;
}

export interface EditorState {
  partId: string | undefined;
  working: Process | undefined;
  /** What the working copy started from; undefined when started from scratch. */
  base: Process | undefined;
  /** Expanded step (op id). */
  open: string | undefined;
  saving: Saving | undefined;
  /** Problems from the last save (server lines mapped to steps, or the local checks). */
  problems: Problems;
  savedAt: number | undefined;
}

export const useEditor = create<EditorState>(() => ({
  partId: undefined,
  working: undefined,
  base: undefined,
  open: undefined,
  saving: undefined,
  problems: NO_PROBLEMS,
  savedAt: undefined,
}));

const SAVE_TIMEOUT_MS = 20_000;

export function isDirty(s: Pick<EditorState, "working" | "base">): boolean {
  if (!s.working) return false;
  if (!s.base) return true;
  return !sameProcess(s.working, s.base);
}

/**
 * Keep the editor on the open Part's saved process: start from it, follow new versions while
 * there are no unsaved edits, start over when another Part opens.
 */
export function syncEditor(partId: string | undefined, saved: Process | undefined): void {
  const s = useEditor.getState();
  if (s.partId !== partId) {
    useEditor.setState({ partId, working: saved ? structuredClone(saved) : undefined, base: saved, open: undefined, saving: undefined, problems: NO_PROBLEMS, savedAt: undefined });
    return;
  }
  if (saved === s.base || s.saving) return;
  if (!isDirty(s)) useEditor.setState({ working: saved ? structuredClone(saved) : undefined, base: saved });
}

/** Throw away the edits and load what's saved now. */
export function loadSaved(saved: Process | undefined): void {
  useEditor.setState({ working: saved ? structuredClone(saved) : undefined, base: saved, problems: NO_PROBLEMS, open: undefined });
}

export function startScratch(partId: string, name: string): void {
  const p = emptyProcess(partId, name);
  useEditor.setState({ partId, working: p, base: undefined, open: undefined, problems: NO_PROBLEMS, savedAt: undefined });
}

export function editProcess(fn: (p: Process) => Process): void {
  const s = useEditor.getState();
  if (!s.working) return;
  const edited = fn(s.working);
  if (edited === s.working) return;
  const next = withStepLabels(edited); // moved, added or removed: the numbers follow
  useEditor.setState({ working: next, problems: { ...s.problems, general: [] } });
}

/** Edit one step; its problems from the last save are cleared (they may be fixed now). */
export function editOp(index: number, op: Op): void {
  const s = useEditor.getState();
  if (!s.working || !s.working.ops[index]) return;
  const prev = s.working.ops[index];
  const ops = { ...s.problems.ops };
  if (prev) delete ops[prev.id];
  delete ops[op.id];
  useEditor.setState({ working: withStepLabels({ ...s.working, ops: s.working.ops.map((o, i) => (i === index ? op : o)) }), problems: { ...s.problems, ops, general: [] } });
}

export function setOpen(id: string | undefined): void {
  useEditor.setState({ open: id });
}

export function revertEdits(): void {
  const s = useEditor.getState();
  useEditor.setState({ working: s.base ? structuredClone(s.base) : undefined, problems: NO_PROBLEMS, open: undefined });
}

/** Check, then send. Local problems stop it before anything is sent. */
export function saveEdits(gcodeFiles: readonly string[] | undefined): void {
  const s = useEditor.getState();
  if (!s.working || s.saving) return;
  const local = localProblems(s.working, gcodeFiles);
  if (problemCount(local) > 0) {
    useEditor.setState({ problems: local, open: firstProblemOp(s.working, local) ?? s.open });
    return;
  }
  const toasts = useStore.getState().toasts;
  const at = Date.now();
  useEditor.setState({ saving: { prev: useProjectStore.getState().processes[s.working.id], afterToast: toasts[toasts.length - 1]?.id ?? 0, at }, problems: NO_PROBLEMS });
  send({ type: "processSave", process: { ...s.working, version: s.base?.version ?? 0 } });
  setTimeout(() => {
    const cur = useEditor.getState().saving;
    if (cur?.at === at) useEditor.setState({ saving: undefined, problems: { ...NO_PROBLEMS, general: ["No answer from the controller. Check the connection, then save again."] } });
  }, SAVE_TIMEOUT_MS);
}

function firstProblemOp(p: Process, pr: Problems): string | undefined {
  return p.ops.find((o) => (pr.ops[o.id]?.length ?? 0) > 0)?.id;
}

// Saved: the server broadcasts the new version.
useProjectStore.subscribe((ps) => {
  const s = useEditor.getState();
  if (!s.saving || !s.working) return;
  const cur = ps.processes[s.working.id];
  if (!cur || cur === s.saving.prev) return;
  useEditor.setState({ saving: undefined, base: cur, working: structuredClone(cur), problems: NO_PROBLEMS, savedAt: Date.now() });
});

// Not saved: the problems come back as a notification, one line per problem.
useStore.subscribe((st) => {
  const s = useEditor.getState();
  if (!s.saving || !s.working) return;
  const saving = s.saving;
  const t = st.toasts.find((x) => x.id > saving.afterToast && x.level === "error" && (x.title === "Process not saved" || x.title === "Error"));
  if (!t) return;
  const problems = parseServerProblems(t.body ?? t.title, s.working);
  useEditor.setState({ saving: undefined, problems, open: firstProblemOp(s.working, problems) ?? s.open });
  // shown next to the steps instead
  if (t.title === "Process not saved") queueMicrotask(() => dismissToast(t.id));
});
