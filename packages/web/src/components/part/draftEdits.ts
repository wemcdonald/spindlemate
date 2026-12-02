/**
 * Which drafts the person changed in this browser (a rename, an answer, a new span): closing the
 * sheet on one of them asks first. Plain module state; read when Escape is pressed.
 */
const edited = new Set<string>();

export function noteDraftEdit(draftId: string): void {
  edited.add(draftId);
}

export function draftEdited(draftId: string): boolean {
  return edited.has(draftId);
}

export function forgetDraftEdits(draftId: string): void {
  edited.delete(draftId);
}
