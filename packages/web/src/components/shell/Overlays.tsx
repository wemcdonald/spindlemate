import { useEffect, useRef } from "react";
import { openConcept, openDraftSheet, useUi } from "../../ui.ts";
import { ConceptCard } from "../part/ConceptCard.tsx";
import { DraftSheet } from "../part/DraftSheet.tsx";
import { useEscape } from "./Popover.tsx";

/**
 * Full-height sheet for a draft (M3/M4). Desktop: over the Instrument and Bed columns, ending at
 * `right` px from the workspace's right edge so the Copilot column stays visible. Phone: the whole
 * screen under the top bar (the floating STOP stays on top). Escape closes it; Discard is the
 * sheet's own button.
 */
export function SheetHost({ right, phone }: { right: number | undefined; phone: boolean }) {
  const sheet = useUi((s) => s.sheet);
  const box = useRef<HTMLDivElement>(null);
  useEscape(sheet !== undefined, () => openDraftSheet(undefined));
  useEffect(() => {
    if (sheet) box.current?.focus();
  }, [sheet]);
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
      <DraftSheet key={sheet.draftId} draftId={sheet.draftId} />
    </div>
  );
}

/** "How Parts work". The card draws its own overlay and handles Escape. */
export function ConceptHost() {
  const open = useUi((s) => s.conceptOpen);
  if (!open) return null;
  return <ConceptCard onClose={() => openConcept(false)} />;
}
