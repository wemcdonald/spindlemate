import { PartView } from "../part/PartView.tsx";

/** Kept for hosts that still import it: the Part view, opened on Setups. */
export function SetupPanel() {
  return <PartView section="setups" />;
}
