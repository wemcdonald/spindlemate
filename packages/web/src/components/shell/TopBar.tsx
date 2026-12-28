import type { AiLock } from "@spindlemate/protocol";
import { useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { fmtAge, useLive, useNow } from "../../live.ts";
import { stateBand, stopAll } from "../../machine.ts";
import { useStore } from "../../store.ts";
import { useLeveling } from "../../leveling.ts";
import { useResolvedTheme } from "../../theme.ts";
import { closeSettings, openSettings, setTheme, useUi } from "../../ui.ts";
import { RO_TIP } from "../../util.ts";
import { send } from "../../ws.ts";
import { Icon } from "./icons.tsx";
import { Popover } from "./Popover.tsx";
import { SuggestionsBulb } from "./Suggestions.tsx";

export function StopButton({ className }: { className?: string | undefined }) {
  return (
    <button className={`stop ${className ?? ""}`} onClick={stopAll} aria-label="Stop: feed hold and soft reset" title="Feed hold + soft reset (and stop any plan). No confirm.">
      STOP
    </button>
  );
}

export function Band() {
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

export function Ident() {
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

/** Auto-leveling: shown while the firmware's Z compensation is on, or a grid is being probed. */
function LevelingPill() {
  const st = useLeveling((s) => s.state);
  const link = useStore((s) => s.link);
  if (!st) return null;
  const g = st.grid;
  if (g?.status === "probing") {
    const total = g.xPoints && g.yPoints ? g.xPoints * g.yPoints : undefined;
    return (
      <span className="pill warn" role="status" title="The firmware is probing an auto-leveling grid">
        Leveling {g.samples.length}
        {total !== undefined ? `/${total}` : ""}
      </span>
    );
  }
  if (!st.active) return null;
  const grid = g?.status === "done" ? `Last grid: ${g.xPoints} x ${g.yPoints}, range ${g.range?.toFixed(3) ?? "?"} mm${g.file ? `, for ${g.file.split("/").pop()}` : ""}. ` : "";
  return (
    <span className="ailock" title={`${grid}Every move gets a Z correction from the grid until it is cleared (M370) or the machine resets. Clear it before a job on other stock.`}>
      <span className="pill ai">Leveling on · range {st.maxDelta?.toFixed(2) ?? "?"} mm</span>
      <button className="small" disabled={link !== "open"} title={link !== "open" ? "Not connected" : "Turn off auto-leveling and clear its grid (M370)"} onClick={() => send({ type: "command", line: "M370" })} aria-label="Clear auto-leveling">
        Clear
      </button>
    </span>
  );
}

function SettingsButton() {
  const open = useUi((s) => s.settingsOpen);
  return (
    <button className={`iconbtn ${open ? "on" : ""}`} aria-pressed={open} onClick={() => (open ? closeSettings() : openSettings())} aria-label="Settings" title={open ? "Back to the machine" : "Settings"}>
      <Icon.gear />
    </button>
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

/**
 * Phone: what the desktop top bar shows besides the state and STOP, behind ⋯ at the end of the Now
 * bar line. The button is marked when something in it needs a look (link not live, read-only, an
 * AI holding the lock, leveling on).
 */
export function PhoneMenu() {
  const [open, setOpen] = useState(false);
  const btn = useRef<HTMLButtonElement>(null);
  const readOnly = useStore((s) => s.readOnly);
  const lock = useStore((s) => s.aiLock?.holder !== undefined);
  const leveling = useLeveling((s) => s.state?.active === true || s.state?.grid?.status === "probing");
  const settingsOpen = useUi((s) => s.settingsOpen);
  const live = useLive();
  const t = useResolvedTheme();
  const next = t === "dark" ? "light" : "dark";
  const flag = readOnly || lock || leveling || live.level !== "live";
  const close = () => setOpen(false);
  return (
    <>
      <button ref={btn} className={`iconbtn pm-btn ${flag ? "flag" : ""}`} aria-label="Machine, search and settings" aria-haspopup="dialog" aria-expanded={open} title="Machine, search and settings" onClick={() => setOpen(!open)}>
        <Icon.more />
      </button>
      <Popover anchor={btn} open={open} onClose={close} label="Machine, search and settings" className="phone-menu" align="end" arrow>
        <div className="pm">
          <div className="pm-id">
            <Ident />
            <LivePill />
          </div>
          {(readOnly || lock || leveling) && (
            <div className="pm-pills">
              {readOnly && (
                <span className="pill warn ro" title={RO_TIP}>
                  Read-only
                </span>
              )}
              <AiLockPill />
              <LevelingPill />
            </div>
          )}
          <div className="pm-acts">
            <button onClick={() => { close(); useUi.setState({ paletteOpen: true }); }}>
              <Icon.search /> Search and commands
            </button>
            <button onClick={() => { close(); if (settingsOpen) closeSettings(); else openSettings(); }}>
              <Icon.gear /> {settingsOpen ? "Back to the machine" : "Settings"}
            </button>
            <button onClick={() => { close(); setTheme(next); }}>
              {t === "dark" ? <Icon.sun /> : <Icon.moon />} {next === "light" ? "Light theme" : "Dark theme"}
            </button>
          </div>
        </div>
      </Popover>
    </>
  );
}

/** The desktop and tablet top bar. The phone folds it into the Now bar line (NowBar.tsx). */
export function TopBar() {
  const readOnly = useStore((s) => s.readOnly);
  return (
    <header className="top">
      <Band />
      <Ident />
      <LivePill />
      {readOnly && (
        <span className="pill warn ro" title={RO_TIP}>
          Read-only
        </span>
      )}
      <AiLockPill />
      <LevelingPill />
      <div className="sp" />
      <SuggestionsBulb />
      <button className="kbar" onClick={() => useUi.setState({ paletteOpen: true })} aria-label="Open command palette" aria-keyshortcuts="Meta+K Control+K" title="Command palette: run commands, open files, ask the copilot (Cmd/Ctrl+K)">
          <Icon.search />
          <span>Command or ask…</span>
          <kbd>⌘K</kbd>
        </button>
      <SettingsButton />
      <ThemeToggle />
      <StopButton />
    </header>
  );
}
