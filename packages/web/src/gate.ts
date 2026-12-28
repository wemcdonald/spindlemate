import type { JobPhase } from "@spindlemate/protocol";
import { useStore } from "./store.ts";
import { RO_TIP } from "./util.ts";

const ACTIVE: readonly JobPhase[] = ["uploading", "starting", "running", "paused", "toolchange"];
export const PLAN_RUNNING_TIP = "Plan running — use Stop or Hold";

export const isJobActive = (p: JobPhase): boolean => ACTIVE.includes(p);

/** Reason a new job can't start now, or undefined when it can. */
export function useRunBlock(): string | undefined {
  const { link, readOnly, connection, status, job, plans } = useStore();
  if (readOnly) return RO_TIP;
  if (link !== "open") return "Not connected to the server";
  if (connection !== "connected") return `Machine is ${connection}`;
  if (status?.state !== "Idle") return `Machine state is ${status?.state ?? "unknown"}, must be Idle`;
  if (isJobActive(job.phase)) return `A job is already active (${job.phase})`;
  if (Object.values(plans).some((p) => p.status === "running")) return PLAN_RUNNING_TIP;
  return undefined;
}
