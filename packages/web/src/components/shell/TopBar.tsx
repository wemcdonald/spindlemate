import type { AiLock } from "@mc/protocol";
import { useShallow } from "zustand/react/shallow";
import { fmtAge, useLive, useNow } from "../../live.ts";
import { stateBand, stopAll } from "../../machine.ts";
import { useStore } from "../../store.ts";
import { useResolvedTheme } from "../../theme.ts";
import { applyPreset, PRESET_HINT, PRESET_LABEL, PRESETS, setTheme, useUi } from "../../ui.ts";
import { RO_TIP } from "../../util.ts";
import { send } from "../../ws.ts";
import { Icon } from "./icons.tsx";
import { SuggestionsBulb } from "./Suggestions.tsx";

export function StopButton({ className }: { className?: string | undefined }) {
  return (
    <button className={`stop ${className ?? ""}`} onClick={stopAll} aria-label="Stop: feed hold and soft reset" title="Feed hold + soft reset (and stop any plan). No confirm.">
      STOP
    </button>
  );
}

function Band() {
  const band = useStore(useShallow((s) => stateBand(s)));
  const live = useLive();
  // never show a stale state as if it were live (brief incident [7]): mark it and say how old it is
  const stale = live.level === "stale" && band.tone !== "off";
  const detail = stale ? live.seen : band.detail;
  return (
    <div className={`stateband tone-${band.tone} ${stale ? "is-stale" : ""}`} role="status" aria-live="polite" aria-label={`Machine ${band.label}${stale ? " (stale)" : ""}${detail ? `, ${detail}` : ""}`}>
      <b>
        {band.label}
        {stale ? "?" : ""}
      </b>
      {detail && <small>{detail}</small>}
    </div>
  );
}

function Ident() {
  const identity = useStore((s) => s.identity);
  const name = identity?.name ?? identity?.host ?? "No machine";
  const sub = identity ? [identity.firmware && `fw ${identity.firmware}`, identity.host].filter(Boolean).join(" · ") : "waiting for discovery";
  return (
    <div className="ident">
      <b title={name}>{name}</b>
      <span title="Firmware version and machine address">{sub}</span>
    </div>
  );
}

export function LivePill({ compact }: { compact?: boolean }) {
  const live = useLive();
  const cls = live.level === "live" ? "" : live.level === "stale" ? "warn" : "bad";
  return (
    <span className={`pill live-pill ${cls}`} role="status" title={live.seen ?? "Status reports arriving"} aria-label={`Link: ${live.label}`}>
      <span className="dot" />
      {compact ? (live.level === "live" ? "Live" : live.level === "stale" ? "Stale" : "Lost") : live.label}
    </span>
  );
}

function holderName(l: AiLock): string {
  const h = l.holder;
  if (!h) return "";
  return h.kind === "controller_agent" ? "Copilot" : h.kind === "part_agent" ? `Part agent · ${h.name}` : `MCP · ${h.name}`;
}

function AiLockPill() {
  const lock = useStore((s) => s.aiLock);
  const link = useStore((s) => s.link);
  const now = useNow();
  if (!lock?.holder) return null;
  const since = lock.since !== undefined ? ` · ${fmtAge(now - lock.since)}` : "";
  return (
    <span className="ailock" title="One AI agent at a time may propose and run plans. Humans are never locked out.">
      <span className="pill ai" title="Which AI agent currently holds the hardware lock">
        <Icon.bolt />
        AI: {holderName(lock)}
        {since}
      </span>
      <button className="small" disabled={link !== "open"} title={link !== "open" ? "Not connected" : "Take the hardware lock back from the AI agent"} onClick={() => send({ type: "aiLockRelease" })} aria-label="Revoke the AI hardware lock">
        Revoke
      </button>
    </span>
  );
}

function Presets() {
  const preset = useUi((s) => s.preset);
  return (
    <div className="presets" role="tablist" aria-label="Layout preset" title="Pane layout preset">
      {PRESETS.map((p) => (
        <button key={p} role="tab" aria-selected={preset === p} className={preset === p ? "on" : ""} title={`${PRESET_LABEL[p]} layout: ${PRESET_HINT[p]}`} onClick={() => applyPreset(p)}>
          {PRESET_LABEL[p]}
        </button>
      ))}
    </div>
  );
}

function ThemeToggle() {
  const t = useResolvedTheme();
  const next = t === "dark" ? "light" : "dark";
  return (
    <button className="iconbtn" onClick={() => setTheme(next)} aria-label={`Switch to ${next} theme`} title={`Switch to ${next} theme`}>
      {t === "dark" ? <Icon.moon /> : <Icon.sun />}
    </button>
  );
}

export function TopBar({ phone }: { phone: boolean }) {
  const readOnly = useStore((s) => s.readOnly);
  return (
    <header className="top">
      <Band />
      <Ident />
      <LivePill compact={phone} />
      {readOnly && !phone && (
        <span className="pill warn ro" title={RO_TIP}>
          Read-only
        </span>
      )}
      <AiLockPill />
      <div className="sp" />
      {!phone && <Presets />}
      <SuggestionsBulb />
      {!phone && (
        <button className="kbar" onClick={() => useUi.setState({ paletteOpen: true })} aria-label="Open command palette" aria-keyshortcuts="Meta+K Control+K" title="Command palette: run commands, open files, ask the copilot (Cmd/Ctrl+K)">
          <Icon.search />
          <span>Command or ask…</span>
          <kbd>⌘K</kbd>
        </button>
      )}
      {phone && (
        <button className="iconbtn" onClick={() => useUi.setState({ paletteOpen: true })} aria-label="Open command palette" title="Command palette">
          <Icon.search />
        </button>
      )}
      <ThemeToggle />
      {!phone && <StopButton />}
    </header>
  );
}
