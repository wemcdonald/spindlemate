import { useMemo } from "react";
import type { Plan } from "@spindlemate/protocol";
import type { PlanActions } from "./components/copilot/PlanCard.tsx";
import { isJobActive } from "./gate.ts";
import { useStore } from "./store.ts";
import { send } from "./ws.ts";

export const planActions: PlanActions = {
  approve: (id) => send({ type: "planApprove", id, confirmFirst: true }),
  decline: (id) => send({ type: "planDecline", id }),
  continue: (id) => send({ type: "planContinue", id }),
  skip: (id) => send({ type: "planContinue", id, skip: true }),
  stop: () => send({ type: "planStop" }),
  cancel: (id) => send({ type: "planCancel", id }),
};

export const isPlanActive = (p: Plan): boolean => p.status === "running" || p.status === "paused";
export const isPlanPending = (p: Plan): boolean => p.status === "proposed" || isPlanActive(p);

/** All known plans, newest first. */
export function usePlanList(): Plan[] {
  const plans = useStore((s) => s.plans);
  return useMemo(() => Object.values(plans).sort((a, b) => b.createdAt - a.createdAt), [plans]);
}

/** True while some plan is running or paused (another can't start; Stop should also stop the plan). */
export function usePlanActive(): boolean {
  return useStore((s) => Object.values(s.plans).some(isPlanActive));
}

/** True while a plan is running (not paused): manual machine controls are refused by the server. */
export function usePlanRunning(): boolean {
  return useStore((s) => Object.values(s.plans).some((p) => p.status === "running"));
}

/** Approving needs no other active plan and no job running. */
export function usePlanBusy(): boolean {
  const plan = usePlanActive();
  const job = useStore((s) => isJobActive(s.job.phase));
  return plan || job;
}
