import { create } from "zustand";
import type { DraftErrorReason } from "@spindlemate/protocol";
import { useProjectStore } from "../../projectStore.ts";
import { addToast } from "../../store.ts";
import { openDraftingSheet, openDraftSheet, useUi, type DraftSource } from "../../ui.ts";
import { send } from "../../ws.ts";
import { newDraftId } from "./draftModel.ts";

/**
 * Asking the server for a draft ("Make one from today's session", "Draft steps from this Part's
 * files", a suggestion's button) and showing it. The sheet opens at once with a skeleton
 * ("Reading the repo…"), then shows the draft that comes back, or why there is none. Module
 * state, so the button that asked (a concept card, a menu) can close before the answer arrives.
 */

export type DraftAsk = { type: "draftFromSession"; from: number | undefined; to: number | undefined } | { type: "draftFromPart"; partId: string };

interface Pending {
  kind: DraftAsk["type"];
  before: Set<string>;
  draftError: unknown;
  at: number;
}

interface DraftRequestState {
  pending: Pending | undefined;
  /** The last ask (the sheet's "Try again"). */
  last: DraftAsk | undefined;
  /** Last failure, in plain words (shown by the sheet and the button that asked). */
  error: string | undefined;
  /** Why there is no draft, when it isn't a failure ("empty_session": nothing to save yet). */
  reason: DraftErrorReason | undefined;
}

export const useDraftRequest = create<DraftRequestState>(() => ({ pending: undefined, last: undefined, error: undefined, reason: undefined }));

/** No draft after this long: say so instead of spinning forever. */
const TIMEOUT_MS = 90_000;

export const sourceOf = (ask: DraftAsk): DraftSource => (ask.type === "draftFromPart" ? "repo" : "session");

export function requestDraft(ask: DraftAsk): void {
  const ps = useProjectStore.getState();
  const at = Date.now();
  useDraftRequest.setState({
    pending: { kind: ask.type, before: new Set(Object.keys(ps.drafts)), draftError: ps.draftError, at },
    last: ask,
    error: undefined,
    reason: undefined,
  });
  openDraftingSheet(sourceOf(ask));
  send(ask);
  setTimeout(() => {
    const p = useDraftRequest.getState().pending;
    if (p?.at === at) fail("No draft came back. The controller may still be reading the files; try again in a minute.", undefined);
  }, TIMEOUT_MS);
}

/** The person closed the waiting sheet: a draft that arrives later doesn't reopen it. */
export function cancelDraftRequest(): void {
  useDraftRequest.setState({ pending: undefined });
}

function fail(message: string, reason: DraftErrorReason | undefined): void {
  const waiting = useUi.getState().sheet?.kind === "drafting";
  useDraftRequest.setState({ pending: undefined, error: message, reason });
  // the waiting sheet shows it; if that was closed, say it in a toast
  if (!waiting) {
    if (reason === "empty_session") addToast({ level: "info", title: "Nothing to save yet", body: "Run a file first: the steps come from what you do." });
    else addToast({ level: "error", title: "Couldn't draft the steps", body: message });
  }
}

export function clearDraftError(): void {
  useDraftRequest.setState({ error: undefined, reason: undefined });
}

useProjectStore.subscribe((s) => {
  const p = useDraftRequest.getState().pending;
  if (!p) return;
  const id = newDraftId(p.before, s.drafts);
  if (id !== undefined) {
    useDraftRequest.setState({ pending: undefined, error: undefined, reason: undefined });
    openDraftSheet(id);
    return;
  }
  // an error about a draft that was already there is that draft's, not this request's
  const e = s.draftError;
  if (e !== undefined && e !== p.draftError && (e.draftId === undefined || !p.before.has(e.draftId))) fail(e.message, e.reason);
});
// (Other error toasts while waiting, e.g. "That suggestion is gone." from the suggestion button
// pressed with the request, aren't about the draft: only draftError or the timeout end the wait.)
