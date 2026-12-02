import { create } from "zustand";
import { useProjectStore } from "../../projectStore.ts";
import { addToast, useStore } from "../../store.ts";
import { openDraftSheet } from "../../ui.ts";
import { send } from "../../ws.ts";
import { newDraftId } from "./draftModel.ts";

/**
 * Asking the server for a draft ("Make one from today's session", "Draft steps from this Part's
 * files") and opening the review sheet for the draft that comes back. Module state, so the button
 * that asked (a concept card, an empty state) can close before the answer arrives.
 */

type DraftAsk = { type: "draftFromSession"; from: number | undefined; to: number | undefined } | { type: "draftFromPart"; partId: string };

interface Pending {
  kind: DraftAsk["type"];
  before: Set<string>;
  afterToast: number;
  draftError: unknown;
  at: number;
}

interface DraftRequestState {
  pending: Pending | undefined;
  /** Last failure, in plain words (shown by the button that asked). */
  error: string | undefined;
}

export const useDraftRequest = create<DraftRequestState>(() => ({ pending: undefined, error: undefined }));

/** No draft after this long: say so instead of spinning forever. */
const TIMEOUT_MS = 90_000;

export function requestDraft(ask: DraftAsk): void {
  const toasts = useStore.getState().toasts;
  const ps = useProjectStore.getState();
  const at = Date.now();
  useDraftRequest.setState({
    pending: { kind: ask.type, before: new Set(Object.keys(ps.drafts)), afterToast: toasts[toasts.length - 1]?.id ?? 0, draftError: ps.draftError, at },
    error: undefined,
  });
  send(ask);
  setTimeout(() => {
    const p = useDraftRequest.getState().pending;
    if (p?.at === at) fail("No draft came back. The controller may still be reading the files; try again in a minute.");
  }, TIMEOUT_MS);
}

function fail(message: string): void {
  useDraftRequest.setState({ pending: undefined, error: message });
}

export function clearDraftError(): void {
  useDraftRequest.setState({ error: undefined });
}

useProjectStore.subscribe((s) => {
  const p = useDraftRequest.getState().pending;
  if (!p) return;
  const id = newDraftId(p.before, s.drafts);
  if (id !== undefined) {
    useDraftRequest.setState({ pending: undefined, error: undefined });
    openDraftSheet(id);
    return;
  }
  if (s.draftError !== undefined && s.draftError !== p.draftError) {
    const msg = s.draftError.message;
    fail(msg);
    addToast({ level: "error", title: "Couldn't draft the steps", body: msg });
  }
});

// A server without the drafting feature answers with a plain error.
useStore.subscribe((s) => {
  const p = useDraftRequest.getState().pending;
  if (!p) return;
  const t = s.toasts.find((x) => x.id > p.afterToast && x.level === "error");
  if (t) fail(t.body ?? t.title);
});
