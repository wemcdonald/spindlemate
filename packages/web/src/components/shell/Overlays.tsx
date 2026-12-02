import { useEffect, useRef } from "react";
import { openConcept, useUi } from "../../ui.ts";
import { ConceptCard } from "../part/ConceptCard.tsx";
import { DraftSheet, DraftSheetWaiting } from "../part/DraftSheet.tsx";

/**
 * Full-height sheet for a draft (M3/M4). Desktop: over the Instrument and Bed columns, ending at
 * `right` px from the workspace's right edge so the Copilot column stays visible. Phone: the whole
 * screen under the top bar (the floating STOP stays on top). The sheet handles Escape itself
 * (asking first when the draft was edited); Discard is its own button.
 */
export function SheetHost({ right, phone }: { right: number | undefined; phone: boolean }) {
  const sheet = useUi((s) => s.sheet);
  const box = useRef<HTMLDivElement>(null);
  const open = sheet !== undefined;
  useEffect(() => {
    if (open) box.current?.focus();
  }, [open]);
  if (!sheet) return null;
  return (
    <div
      ref={box}
      tabIndex={-1}
      className={`sheet-host ${phone ? "phone" : ""}`}
      style={phone ? undefined : { right }}
      role="dialog"
      aria-modal="false"
      aria-label="Draft steps"
    >
      {sheet.kind === "draft" ? <DraftSheet key={sheet.draftId} draftId={sheet.draftId} /> : <DraftSheetWaiting source={sheet.source} />}
    </div>
  );
}

/** "How Parts work". The card draws its own overlay and handles Escape. */
export function ConceptHost() {
  const open = useUi((s) => s.conceptOpen);
  if (!open) return null;
  return <ConceptCard onClose={() => openConcept(false)} />;
}
