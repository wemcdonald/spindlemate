import { PartView } from "../part/PartView.tsx";

/** Kept for hosts that still import it: the Part view, opened on Overview. */
export function PartPanel() {
  return <PartView section="overview" />;
}
