/**
 * "Plain controller first" (design: Loops doc_cwVVK52hT8). Process drafts built FOR the user
 * (from a repo/folder scan or from their own session), and suggestions offered at the moment
 * they're useful. Shared contract between the server (scanner, session inference, suggestion
 * engine) and the web (draft review sheets, suggestions slot).
 */
import type { Op, Setup } from "./project.js";

// ---------------------------------------------------------------------------
// Drafts
// ---------------------------------------------------------------------------

/** Where a drafted step (or setup) came from, so the review UI can cite it. */
export interface SourceRef {
  kind: "readme" | "file" | "header" | "session" | "copilot" | "user";
  /** Repo-relative path (readme / file / header). */
  path: string | undefined;
  /** 1-based line in `path`. */
  line: number | undefined;
  /** Epoch ms (session events). */
  at: number | undefined;
  /** The quoted text, short. */
  text: string | undefined;
}

export interface DraftOp {
  op: Op;
  source: SourceRef[];
  /** The drafter guessed (e.g. "flip the part" from a gap): the UI marks it "my guess · rename". */
  guess: boolean;
}

export interface DraftQuestion {
  id: string;
  /** "Both setups zero on G54. Keep each setup's zero and restore it when you switch?" */
  text: string;
  detail: string | undefined;
  /** Steps the answer changes. */
  opIds: string[];
  options: { id: string; label: string; detail: string | undefined }[];
  recommended: string | undefined;
  /** Chosen option id, once answered. */
  answer: string | undefined;
}

export interface ScannedFile {
  /** Repo-relative path. */
  path: string;
  kind: "gcode" | "probe-gcode" | "model" | "doc" | "other";
  tools: number[];
  wcs: string[];
  estimatedSec: number | undefined;
  /** e.g. "stock 80 × 60 × 8 (Makera header)" */
  stock: string | undefined;
  /** Short facts shown under the file: "probing only: 3 × G38.2, then G10 L20 P0". */
  notes: string[];
}

export interface ScanSummary {
  files: ScannedFile[];
  readme:
    | {
        path: string;
        /** The section used, e.g. "Making one". */
        heading: string | undefined;
        lines: { n: number; text: string; used: boolean }[];
      }
    | undefined;
}

/** One row of the session timeline (M4), grouped from journal events. */
export interface SessionItem {
  /** Stable within a draft: index-based ids are fine. */
  id: string;
  at: number;
  kind: "home" | "jog" | "probe" | "file" | "mdi" | "offset" | "toolchange" | "gap" | "read" | "other";
  text: string;
  detail: string | undefined;
  /** Doesn't change the part (jogs, reads): greyed and left out of the steps by default. */
  minor: boolean;
  /** Needs an answer (e.g. an offset typed by hand). */
  flagged: boolean;
}

export type DraftOrigin =
  | { kind: "repo"; partId: string }
  | { kind: "session"; from: number; to: number }
  | { kind: "blank" };

export interface ProcessDraft {
  id: string;
  origin: DraftOrigin;
  /** Part the draft saves into; undefined = a new Part named `name`. */
  partId: string | undefined;
  name: string;
  setups: Setup[];
  ops: DraftOp[];
  questions: DraftQuestion[];
  /** Repo/folder drafts: what the scan found (M3 left column). */
  found: ScanSummary | undefined;
  /** Session drafts: the timeline (M4 left column) and the selected span. */
  timeline: SessionItem[] | undefined;
  selection: { from: number; to: number } | undefined;
  /** Plain-words list of what was left out: "12 jog moves", "a $# read". */
  leftOut: string[];
  createdAt: number;
}

// ---------------------------------------------------------------------------
// Suggestions
// ---------------------------------------------------------------------------

export type SuggestionTrigger =
  | "file_repeat"
  | "multi_file_session"
  | "probe_then_typed_offset"
  | "repo_without_process"
  | "wcs_changed_since_last_run"
  | "manual_tool_calibrate";

/** What the client does when an action button is pressed (the server also records the choice). */
export type SuggestionActionKind =
  | "draft_session"
  | "draft_part"
  | "open_concept"
  | "open_journal"
  | "dismiss"
  | "never";

export interface Suggestion {
  id: string;
  trigger: SuggestionTrigger;
  title: string;
  body: string;
  actions: { id: string; label: string; kind: SuggestionActionKind; primary: boolean }[];
  /** Context the action needs, e.g. { partId } for draft_part, { from, to } for draft_session. */
  context: Record<string, string | number>;
  createdAt: number;
}

// ---------------------------------------------------------------------------
// WebSocket messages (appended to ServerMessage / ClientMessage in api.ts)
// ---------------------------------------------------------------------------

export type DraftErrorReason = "empty_session";

export type OnboardingServerMessage =
  | { type: "draft"; draft: ProcessDraft }
  | { type: "draftSaved"; draftId: string; partId: string }
  /**
   * `reason` "empty_session": the journal span had nothing to make steps from (no files, probes or
   * offsets), so the sheet says "run a file first" instead of showing an error.
   */
  | { type: "draftError"; draftId: string | undefined; message: string; reason: DraftErrorReason | undefined }
  /** Full list of live (not dismissed) suggestions, newest first. */
  | { type: "suggestions"; suggestions: Suggestion[] };

export type OnboardingClientMessage =
  /** Scan an imported/opened Part's files and draft its process. */
  | { type: "draftFromPart"; partId: string }
  /** Draft from the journal; undefined bounds = the server picks the span (since stock went in). */
  | { type: "draftFromSession"; from: number | undefined; to: number | undefined }
  /** Replace the server's copy after client edits (name, steps, selection). */
  | { type: "draftUpdate"; draft: ProcessDraft }
  | { type: "draftAnswer"; draftId: string; questionId: string; optionId: string }
  /** Write process.yaml (and PART.md for new Parts) and commit; replies draftSaved or draftError. */
  | { type: "draftSave"; draftId: string }
  | { type: "draftDiscard"; draftId: string }
  /**
   * The draft this client's sheet is showing (undefined = no sheet). The copilot reads it: the open
   * draft goes into its context and is what draft_get / draft_update act on by default.
   */
  | { type: "draftShown"; draftId: string | undefined }
  | { type: "suggestionsList" }
  | { type: "suggestionAct"; id: string; actionId: string };
