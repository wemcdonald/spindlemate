import type { ProcessDraft } from "@mc/protocol";

/**
 * STUB (stream B replaces it): the draft steps list (setups → steps with "from README:12" cites,
 * guess marks, questions). Used by the repo-import and session sheets. Edits go out as
 * `draftUpdate` / `draftAnswer`.
 */
export function DraftReview({ draft }: { draft: ProcessDraft }) {
  return <div className="draft-review">{draft.ops.length} steps</div>;
}
