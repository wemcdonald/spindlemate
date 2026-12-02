import { useProjectStore } from "../../projectStore.ts";
import { addToast } from "../../store.ts";
import { openDraftSheet } from "../../ui.ts";

let stopWaiting: (() => void) | undefined;

/** How long to wait for the server's draft before giving up quietly. */
const WAIT_MS = 120_000;

/**
 * After asking the server for a draft (`draftFromSession` / `draftFromPart`): open the sheet for
 * the next draft that arrives. Call it before sending, so a fast reply isn't missed. A draft error
 * that isn't about an existing draft ends the wait with a toast.
 */
export function openNextDraft(): void {
  stopWaiting?.();
  const known = new Set(Object.keys(useProjectStore.getState().drafts));
  const done = () => {
    unsub();
    clearTimeout(timer);
    if (stopWaiting === done) stopWaiting = undefined;
  };
  const unsub = useProjectStore.subscribe((s, prev) => {
    const id = Object.keys(s.drafts).find((k) => !known.has(k));
    if (id !== undefined) {
      done();
      openDraftSheet(id);
      return;
    }
    const err = s.draftError;
    if (err && err !== prev.draftError && (err.draftId === undefined || !known.has(err.draftId))) {
      done();
      addToast({ level: "error", title: "Couldn't draft the steps", body: err.message });
    }
  });
  const timer = setTimeout(done, WAIT_MS);
  stopWaiting = done;
}
