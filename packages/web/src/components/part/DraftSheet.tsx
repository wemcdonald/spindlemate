import { useProjectStore } from "../../projectStore.ts";
import { openDraftSheet } from "../../ui.ts";
import { send } from "../../ws.ts";
import { DraftReview } from "./DraftReview.tsx";

/**
 * STUB (stream D replaces it): the full-height draft sheet over Instrument + Bed (mockups M3/M4).
 * The shell renders it while `useUi().sheet` is set; the Copilot pane stays visible beside it.
 */
export function DraftSheet({ draftId }: { draftId: string }) {
  const draft = useProjectStore((s) => s.drafts[draftId]);
  if (!draft) return <div className="sheet-empty">Working on the draft…</div>;
  return (
    <div className="draft-sheet">
      <header>
        <h2>{draft.name}</h2>
        <button onClick={() => { send({ type: "draftDiscard", draftId }); openDraftSheet(undefined); }}>Discard</button>
        <button className="primary" onClick={() => send({ type: "draftSave", draftId })}>Save Part</button>
      </header>
      <DraftReview draft={draft} />
    </div>
  );
}
