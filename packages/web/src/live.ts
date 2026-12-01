import { useEffect, useState } from "react";
import { PLAN_RUNNING_TIP } from "./gate.ts";
import { usePlanRunning } from "./plans.ts";
import { useStore } from "./store.ts";
import { RO_TIP } from "./util.ts";

/** Status older than this is stale (amber); link down is lost (red). */
export const STALE_MS = 1500;

/** Re-render every `ms` (shared ticker, so many subscribers cost one timer). */
const listeners = new Set<() => void>();
let ticker: ReturnType<typeof setInterval> | undefined;
export function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const f = () => setNow(Date.now());
    listeners.add(f);
    if (!ticker) ticker = setInterval(() => listeners.forEach((l) => l()), 250);
    return () => {
      listeners.delete(f);
      if (listeners.size === 0 && ticker) {
        clearInterval(ticker);
        ticker = undefined;
      }
    };
  }, []);
  return now;
}

export type Freshness = "live" | "stale" | "lost";

export interface Live {
  level: Freshness;
  /** ms since the last status report; undefined = never had one */
  ageMs: number | undefined;
  /** short label for the pill: "Live · 0.2 s", "Stale · 14 s", "Lost" */
  label: string;
  /** "last seen 14 s ago" style sentence, undefined when live */
  seen: string | undefined;
}

export function fmtAge(ms: number): string {
  const s = ms / 1000;
  if (s < 10) return `${s.toFixed(1)} s`;
  if (s < 120) return `${Math.round(s)} s`;
  if (s < 7200) return `${Math.round(s / 60)} min`;
  return `${Math.round(s / 3600)} h`;
}

export function useLive(): Live {
  const now = useNow();
  const link = useStore((s) => s.link);
  const connection = useStore((s) => s.connection);
  const statusAt = useStore((s) => s.statusAt);
  const age = statusAt === undefined ? undefined : Math.max(0, now - statusAt);
  const seen = age === undefined ? "no data yet" : `last seen ${fmtAge(age)} ago`;
  if (link !== "open") return { level: "lost", ageMs: age, label: link === "connecting" ? "Connecting" : "Server lost", seen };
  if (connection === "disconnected" || connection === "released" || connection === "connecting") {
    return { level: "lost", ageMs: age, label: connection === "released" ? "Released" : connection === "connecting" ? "Connecting" : "No machine", seen };
  }
  if (connection === "stale" || age === undefined || age > STALE_MS) {
    return { level: "stale", ageMs: age, label: age === undefined ? "Stale" : `Stale · ${fmtAge(age)}`, seen };
  }
  return { level: "live", ageMs: age, label: `Live · ${fmtAge(age)}`, seen: undefined };
}

/**
 * Why motion controls (jog, home, probe, quick actions that move) are disabled right now, or
 * undefined when they're allowed. Stale data disables motion (incident [7]).
 */
export function useMotionBlock(): string | undefined {
  const readOnly = useStore((s) => s.readOnly);
  const live = useLive();
  const planRunning = usePlanRunning();
  if (readOnly) return RO_TIP;
  if (live.level === "lost") return `${live.label}: ${live.seen ?? "no data"}`;
  if (live.level === "stale") return `stale data (${live.seen ?? "no data"})`;
  if (planRunning) return PLAN_RUNNING_TIP;
  return undefined;
}

/** Why non-motion commands (hold, light, unlock) can't be sent, or undefined. */
export function useCommandBlock(): string | undefined {
  const readOnly = useStore((s) => s.readOnly);
  const link = useStore((s) => s.link);
  if (readOnly) return RO_TIP;
  if (link !== "open") return "Not connected to the server";
  return undefined;
}
