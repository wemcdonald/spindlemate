import { PartPanel } from "../run/PartPanel.tsx";
import { RunPanel } from "../run/RunPanel.tsx";
import { SetupPanel } from "../run/SetupPanel.tsx";

/**
 * STUB (stream B replaces it): the one Part view (Overview, Steps, Setups, Runs) that the job
 * strip's drawer and the "Part" tab render. Until then it stacks the old panels.
 */
export function PartView({ section }: { section?: "overview" | "steps" | "setups" | "runs" | undefined }) {
  if (section === "runs") return <RunPanel />;
  if (section === "setups") return <SetupPanel />;
  return <PartPanel />;
}
