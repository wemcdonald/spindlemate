import { create } from "zustand";
import type {
  AiLock,
  DraftErrorReason,
  HumanRequest,
  OffsetChange,
  PartDetail,
  PartSummary,
  PartUpdates,
  ProbeState,
  Process,
  ProcessDraft,
  Suggestion,
  RotaryState,
  Run,
  ServerMessage,
  ToolState,
} from "@spindlemate/protocol";

export interface PieceSelection {
  runId: string;
  piece: number;
}

export interface ProjectState {
  parts: PartSummary[];
  /** Id of the open part (the project), undefined when none is open. */
  openPartId: string | undefined;
  /** Detail of the open part, once the server has sent it. */
  part: PartDetail | undefined;
  /** Last fetch result for the open part (shown before pulling). */
  partUpdates: PartUpdates | undefined;
  runs: Record<string, Run>;
  /** User's pick in the run selector; falls back to the newest active/paused run. */
  selectedRunId: string | undefined;
  processes: Record<string, Process>;
  humanRequests: HumanRequest[];
  aiLock: AiLock | undefined;
  tool: ToolState | undefined;
  probe: ProbeState | undefined;
  /** What the firmware says about the rotary (FuncSetting, coordinate.* config). */
  rotary: RotaryState | undefined;
  offsetChanges: OffsetChange[];
  /** Process drafts the server built for this client (repo scan, session). */
  drafts: Record<string, ProcessDraft>;
  /** Last draft error (shown on the sheet). */
  draftError: { draftId: string | undefined; message: string; reason: DraftErrorReason | undefined } | undefined;
  /** The last draft the server saved (the sheet closes and the Part opens on it). */
  draftSaved: { draftId: string; partId: string } | undefined;
  /** Live suggestions, newest first (the top-bar lightbulb). */
  suggestions: Suggestion[];
  /** Selected piece in the run board / traveler. */
  selected: PieceSelection | undefined;
  /** Answers to opCheck (what starting a step now assumes), by "runId|piece|opId". */
  opChecks: Record<string, { warnings: string[]; blockedBy: string[]; at: number }>;
  selectRun: (runId: string | undefined) => void;
  selectPiece: (sel: PieceSelection | undefined) => void;
}

export const useProjectStore = create<ProjectState>((set) => ({
  parts: [],
  openPartId: undefined,
  opChecks: {},
  part: undefined,
  partUpdates: undefined,
  runs: {},
  selectedRunId: undefined,
  processes: {},
  humanRequests: [],
  aiLock: undefined,
  tool: undefined,
  probe: undefined,
  rotary: undefined,
  offsetChanges: [],
  drafts: {},
  draftError: undefined,
  draftSaved: undefined,
  suggestions: [],
  selected: undefined,
  selectRun: (runId) => set({ selectedRunId: runId, selected: undefined }),
  selectPiece: (selected) => set({ selected }),
}));

/** The run the UI is following: the user's pick, else the newest active run, else a paused one. */
export function pickActiveRun(s: Pick<ProjectState, "runs" | "selectedRunId">): Run | undefined {
  if (s.selectedRunId) {
    const r = s.runs[s.selectedRunId];
    if (r) return r;
  }
  const all = Object.values(s.runs).sort((a, b) => b.updatedAt - a.updatedAt);
  return all.find((r) => r.status === "active") ?? all.find((r) => r.status === "paused");
}

/** Hook: the run being followed (stable identity: the run object in the store). */
export function useActiveRun(): Run | undefined {
  return useProjectStore((s) => pickActiveRun(s));
}

function summaryOf(p: PartDetail): PartSummary {
  return { id: p.id, slug: p.slug, name: p.name, origin: p.origin, head: p.head, behind: p.behind, ahead: p.ahead, updatedAt: p.updatedAt };
}

/**
 * Handle project-related server messages. Returns true when the message was consumed, so the
 * shell's ws.ts can skip it.
 */
export const opCheckKey = (runId: string, piece: number, opId: string): string => `${runId}|${piece}|${opId}`;

export function handleProjectMessage(m: ServerMessage): boolean {
  const set = useProjectStore.setState;
  switch (m.type) {
    case "parts":
      set({ parts: m.parts });
      return true;
    case "part":
      set((s) => ({
        part: m.part,
        parts: s.parts.some((p) => p.id === m.part.id)
          ? s.parts.map((p) => (p.id === m.part.id ? summaryOf(m.part) : p))
          : [...s.parts, summaryOf(m.part)],
      }));
      return true;
    case "partUpdates":
      set({ partUpdates: m.updates });
      return true;
    case "openPart":
      set((s) => ({
        openPartId: m.partId,
        part: m.partId !== undefined && s.part?.id === m.partId ? s.part : undefined,
        partUpdates: undefined,
      }));
      return true;
    case "run":
      set((s) => ({ runs: { ...s.runs, [m.run.id]: m.run } }));
      return true;
    case "runs":
      set({ runs: Object.fromEntries(m.runs.map((r) => [r.id, r])) });
      return true;
    case "opCheck":
      set((s) => ({ opChecks: { ...s.opChecks, [opCheckKey(m.runId, m.piece, m.opId)]: { warnings: m.warnings, blockedBy: m.blockedBy, at: Date.now() } } }));
      return true;
    case "process":
      set((s) => ({ processes: { ...s.processes, [m.process.id]: m.process } }));
      return true;
    case "humanRequests":
      set({ humanRequests: m.requests });
      return true;
    case "toolState":
      set({ tool: m.tool, probe: m.probe });
      return true;
    case "rotary":
      set({ rotary: m.rotary });
      return true;
    case "offsetChange":
      set((s) => ({ offsetChanges: [m.change, ...s.offsetChanges.filter((c) => c.id !== m.change.id)].slice(0, 100) }));
      return true;
    case "aiLock":
      set({ aiLock: m.lock });
      return true;
    case "draft":
      set((s) => ({ drafts: { ...s.drafts, [m.draft.id]: m.draft }, draftError: undefined }));
      return true;
    case "draftSaved":
      set((s) => {
        const drafts = { ...s.drafts };
        delete drafts[m.draftId];
        return { drafts, draftSaved: { draftId: m.draftId, partId: m.partId } };
      });
      return true;
    case "draftError":
      set({ draftError: { draftId: m.draftId, message: m.message, reason: m.reason } });
      return true;
    case "suggestions":
      set({ suggestions: m.suggestions });
      return true;
    default:
      return false;
  }
}

// Dev-only: `?fixture=run` loads the demo run so the UI can be reviewed without a server.
if (import.meta.env.DEV && typeof location !== "undefined" && new URLSearchParams(location.search).get("fixture") === "run") {
  void import("./components/run/__fixtures__/demoRun.ts").then((m) => m.loadDemoRun());
}
