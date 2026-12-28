import type { MachineStatus } from "@spindlemate/protocol";
import { isPlanActive } from "./plans.ts";
import { addToast, useStore, type UiState } from "./store.ts";
import { toolName, waitingFor } from "./tools.ts";
import { send } from "./ws.ts";

export type Tone = "ok" | "run" | "warn" | "bad" | "off";

export interface StateBand {
  label: string;
  detail: string | undefined;
  tone: Tone;
}

const TONE: Record<string, Tone> = {
  Idle: "ok",
  Run: "run",
  Jog: "run",
  Home: "run",
  Check: "run",
  Hold: "warn",
  Pause: "warn",
  Wait: "warn",
  Tool: "warn",
  Door: "warn",
  Sleep: "off",
  Alarm: "bad",
};

/** The coloured band at the top-left: what the machine is doing, readable from across the shop. */
export function stateBand(s: Pick<UiState, "link" | "connection" | "status" | "job" | "plans"> & Partial<Pick<UiState, "homed" | "homedRestored">>): StateBand {
  if (s.link !== "open") return { label: "OFFLINE", detail: "server unreachable", tone: "off" };
  if (s.connection === "disconnected" || s.connection === "connecting") return { label: "NO MACHINE", detail: s.connection, tone: "off" };
  if (s.connection === "released") return { label: "RELEASED", detail: "another app has it", tone: "off" };
  const st = s.status?.state;
  if (st === undefined) return { label: "UNKNOWN", detail: "no status yet", tone: "off" };
  const base = st.startsWith("Unknown:") ? st.slice(8) : st;
  if (s.job.phase === "toolchange" || base === "Tool") {
    const t = waitingFor(s.status);
    return { label: "TOOL CHANGE", detail: t !== undefined ? `waiting for ${toolName(t)}` : "waiting for a tool", tone: "warn" };
  }
  const plan = Object.values(s.plans).find(isPlanActive);
  if (plan?.status === "paused") return { label: "PLAN WAITING", detail: plan.title, tone: "warn" };
  if (base === "Alarm") return { label: "ALARM", detail: s.status?.haltReason !== undefined ? `code ${s.status.haltReason}` : "needs attention", tone: "bad" };
  const tone = TONE[base] ?? "warn";
  let detail: string | undefined;
  if (s.job.phase === "running" && s.status?.progress) detail = `job ${s.status.progress.percent.toFixed(0)}%`;
  else if (s.job.phase === "paused") detail = "job paused";
  else if (plan?.status === "running") detail = `plan: ${plan.title}`;
  else if (s.connection === "stale") detail = "link stale";
  else if (base === "Idle") detail = s.homed === true ? (s.homedRestored ? "homed (remembered) · ready" : "homed · ready") : s.homed === false ? "not homed" : "homed? unknown";
  return { label: base.toUpperCase(), detail, tone };
}

/**
 * STOP: feed hold, soft reset, and stop any running plan. Never asks; never disabled. When the
 * server can't be reached it says so (the machine's own E-stop is the fallback).
 */
export function stopAll(): void {
  const s = useStore.getState();
  if (s.link !== "open") {
    addToast({ level: "error", title: "STOP not sent: server unreachable", body: "Use the E-stop on the machine.", sticky: true });
    return;
  }
  send({ type: "realtime", action: "hold" });
  send({ type: "realtime", action: "reset" });
  if (Object.values(s.plans).some(isPlanActive)) send({ type: "planStop" });
  if (s.readOnly) addToast({ level: "warning", title: "Server is read-only", body: "It may refuse STOP. Use the machine's E-stop if it is moving." });
}

export function feedHold(): void {
  if (useStore.getState().link !== "open") return;
  send({ type: "realtime", action: "hold" });
}

export function workPos(st: MachineStatus | undefined, axis: "x" | "y" | "z" | "a"): number | undefined {
  const v = st?.wpos[axis];
  return v === undefined || Number.isNaN(v) ? undefined : v;
}
