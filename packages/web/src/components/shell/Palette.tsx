import { workOriginName } from "@spindlemate/protocol";
import { useEffect, useMemo, useRef, useState } from "react";
import { useRunBlock } from "../../gate.ts";
import { useCommandBlock, useMotionBlock } from "../../live.ts";
import { feedHold, stopAll } from "../../machine.ts";
import { useStore } from "../../store.ts";
import { useProjectStore } from "../../projectStore.ts";
import { availableTabs, openSettings, openTab, resetLayout, revealPane, setTheme, TAB_LABEL, toggleFocus, useUi, type PaneId } from "../../ui.ts";
import { SETTINGS_SECTIONS } from "../settings/SettingsPage.tsx";
import { send } from "../../ws.ts";
import { sendToCopilot } from "../copilot/CopilotPanel.tsx";
import { checkFile, isClearlyOut, runLibraryFile, useTravelContext } from "../job/RunFile.tsx";
import { showOnBed } from "../other/FilesPanel.tsx";
import { useResolvedTheme } from "../../theme.ts";

interface Cmd {
  id: string;
  group: "Machine" | "Layout" | "Files" | "Copilot";
  label: string;
  hint?: string | undefined;
  disabled?: string | undefined;
  run: () => void;
}

/** Subsequence match score (higher is better); undefined = no match. */
function score(q: string, text: string): number | undefined {
  if (!q) return 0;
  const t = text.toLowerCase();
  const idx = t.indexOf(q);
  if (idx >= 0) return 100 - idx;
  let i = 0;
  let s = 0;
  for (const ch of t) {
    if (ch === q[i]) {
      i++;
      s++;
      if (i === q.length) return s;
    }
  }
  return undefined;
}

const PANES: [PaneId, string][] = [["instrument", "Instrument"], ["bed", "Bed"], ["copilot", "Copilot"], ["other", "Panels"]];

function useCommands(): Cmd[] {
  const motion = useMotionBlock();
  const cmd = useCommandBlock();
  const run = useRunBlock();
  const library = useStore((s) => s.library);
  const off = useStore((s) => (s.link !== "open" ? "Not connected" : undefined));
  const parts = useProjectStore((s) => s.parts);
  const openPartId = useProjectStore((s) => s.openPartId);
  const travel = useTravelContext();
  const activeWcs = useStore((s) => s.activeWcs) ?? "G54";
  const theme = useResolvedTheme();
  const toolWaiting = useStore((s) => s.status?.state === "Tool");
  return useMemo(() => {
    const c: Cmd[] = [
      { id: "stop", group: "Machine", label: "STOP (feed hold + soft reset)", run: stopAll },
      { id: "hold", group: "Machine", label: "Feed hold", hint: "Esc", disabled: cmd, run: feedHold },
      { id: "resume", group: "Machine", label: "Resume (cycle start)", disabled: cmd, run: () => send({ type: "realtime", action: "resume" }) },
      { id: "tool-continue", group: "Machine", label: "Continue the tool change", hint: "M490.2", disabled: cmd ?? (toolWaiting ? undefined : "The machine isn't waiting for a tool"), run: () => send({ type: "toolContinue" }) },
      { id: "tool-measure", group: "Machine", label: "Measure the tool in the spindle", hint: "M491", disabled: motion, run: () => send({ type: "toolMeasure" }) },
      { id: "home", group: "Machine", label: "Home all axes", hint: "$H", disabled: motion, run: () => send({ type: "home" }) },
      { id: "unlock", group: "Machine", label: "Unlock", hint: "$X", disabled: cmd, run: () => send({ type: "unlock" }) },
      { id: "reset", group: "Machine", label: "Soft reset", disabled: cmd, run: () => send({ type: "realtime", action: "reset" }) },
      { id: "probez", group: "Machine", label: "Probe Z here…", hint: "opens Probe", run: () => openTab("probe") },
      ...(["Z", "X", "Y"] as const).map((ax) => ({
        id: `zero-${ax}`,
        group: "Machine" as const,
        label: `Zero ${activeWcs} ${ax} here`,
        hint: `G10 L20 P0 ${ax}0`,
        disabled: motion,
        run: () => {
          send({ type: "command", line: `G10 L20 P0 ${ax}0` });
          send({ type: "command", line: "$#" });
        },
      })),
      { id: "light-on", group: "Machine", label: "Light on", hint: "M821", disabled: cmd, run: () => send({ type: "command", line: "M821" }) },
      { id: "light-off", group: "Machine", label: "Light off", hint: "M822", disabled: cmd, run: () => send({ type: "command", line: "M822" }) },
      { id: "offsets", group: "Machine", label: "Read offsets", hint: "$# + $G", disabled: cmd, run: () => { send({ type: "command", line: "$#" }); send({ type: "command", line: "$G" }); } },
      ...(["G54", "G55", "G56", "G57", "G58", "G59"] as const).map((w) => ({ id: `wcs-${w}`, group: "Machine" as const, label: `Use ${workOriginName(w).toLowerCase()}`, hint: w, disabled: cmd, run: () => { send({ type: "command", line: w }); send({ type: "command", line: "$G" }); } })),
      ...PANES.map(([p, l]) => ({ id: `focus-${p}`, group: "Layout" as const, label: `Focus ${l}`, hint: "double-click header", run: () => toggleFocus(p) })),
      ...availableTabs(openPartId !== undefined).map((t) => ({ id: `tab-${t}`, group: "Layout" as const, label: `Open ${TAB_LABEL[t]}`, run: () => openTab(t) })),
      { id: "bed-top", group: "Layout", label: "Bed: top view", run: () => { useUi.setState({ bedView: "top" }); revealPane("bed"); } },
      { id: "bed-front", group: "Layout", label: "Bed: front view", run: () => { useUi.setState({ bedView: "front" }); revealPane("bed"); } },
      { id: "bed-3d", group: "Layout", label: "Bed: 3D view", run: () => { useUi.setState({ bedView: "3d" }); revealPane("bed"); } },
      { id: "theme", group: "Layout", label: `Switch to ${theme === "dark" ? "light" : "dark"} theme`, run: () => setTheme(theme === "dark" ? "light" : "dark") },
      { id: "theme-sys", group: "Layout", label: "Theme: follow system", run: () => setTheme("system") },
      { id: "reset-layout", group: "Layout", label: "Reset the layout (pane sizes, side tab)", run: resetLayout },
      { id: "settings", group: "Layout", label: "Settings", run: () => openSettings() },
      ...SETTINGS_SECTIONS.map((d) => ({ id: `settings-${d.id}`, group: "Layout" as const, label: `Settings: ${d.label}`, run: () => openSettings(d.id) })),
    ];
    for (const f of library.slice(0, 50)) {
      c.push({ id: `show-${f.id}`, group: "Files", label: `Show on bed: ${f.name}`, run: () => { showOnBed(f.id); revealPane("bed"); } });
      // a toolpath clearly past travel needs the "Run anyway?" step, which lives on the Run buttons
      const out = isClearlyOut(checkFile(f, travel)) ? "Outside travel: use Run in the job strip or Files to confirm" : undefined;
      c.push({ id: `run-${f.id}`, group: "Files", label: `Run: ${f.name}`, disabled: run ?? out, run: () => runLibraryFile(f.id) });
    }
    for (const p of parts.slice(0, 30)) {
      if (p.id === openPartId) continue;
      c.push({ id: `part-${p.id}`, group: "Files", label: `Switch to Part: ${p.name}`, disabled: off, run: () => send({ type: "partOpen", partId: p.id }) });
    }
    if (openPartId !== undefined) {
      c.push({ id: "part-close", group: "Files", label: "Close the Part", hint: "back to plain files", disabled: off, run: () => send({ type: "partOpen", partId: undefined }) });
    }
    return c;
  }, [motion, cmd, run, library, activeWcs, theme, parts, openPartId, off, travel, toolWaiting]);
}

/** ⌘K: machine, layout and file actions; anything else goes to the copilot. */
export function Palette() {
  const open = useUi((s) => s.paletteOpen);
  if (!open) return null;
  return <PaletteBody />;
}

function PaletteBody() {
  const [q, setQ] = useState("");
  const [sel, setSel] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const cmds = useCommands();
  const close = () => useUi.setState({ paletteOpen: false });
  const query = q.trim().toLowerCase();
  const matches = useMemo(() => {
    const scored = cmds.map((c) => ({ c, s: score(query, `${c.label} ${c.hint ?? ""} ${c.group}`) })).filter((x): x is { c: Cmd; s: number } => x.s !== undefined);
    if (query) scored.sort((a, b) => b.s - a.s);
    const out = scored.slice(0, 40).map((x) => x.c);
    if (q.trim()) {
      out.push({ id: "ask", group: "Copilot", label: `Ask copilot: ${q.trim()}`, run: () => { if (sendToCopilot(q)) revealPane("copilot"); } });
    }
    return out;
  }, [cmds, query, q]);

  useEffect(() => input.current?.focus(), []);
  useEffect(() => setSel(0), [query]);
  useEffect(() => {
    list.current?.querySelector(`[data-i="${sel}"]`)?.scrollIntoView({ block: "nearest" });
  }, [sel]);

  const exec = (c: Cmd | undefined) => {
    if (!c || c.disabled) return;
    close();
    c.run();
  };

  return (
    <div className="palette-bg" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <div className="palette" role="dialog" aria-modal="false" aria-label="Command palette">
        <input
          ref={input}
          value={q}
          placeholder="Type a command, a file, or ask the copilot…"
          aria-label="Command"
          aria-controls="palette-list"
          aria-activedescendant={`pal-${sel}`}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              close();
            } else if (e.key === "ArrowDown") {
              e.preventDefault();
              setSel((s) => Math.min(matches.length - 1, s + 1));
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              setSel((s) => Math.max(0, s - 1));
            } else if (e.key === "Enter") {
              e.preventDefault();
              exec(matches[sel]);
            }
          }}
        />
        <ul id="palette-list" ref={list} role="listbox">
          {matches.map((c, i) => (
            <li
              key={c.id}
              id={`pal-${i}`}
              data-i={i}
              role="option"
              aria-selected={i === sel}
              aria-disabled={c.disabled !== undefined}
              className={`${i === sel ? "sel" : ""} ${c.disabled ? "off" : ""}`}
              onMouseEnter={() => setSel(i)}
              onClick={() => exec(c)}
              title={c.disabled}
            >
              <span className="pg">{c.group}</span>
              <span className="pl">{c.label}</span>
              {c.disabled ? <span className="ph bad">{c.disabled}</span> : c.hint && <span className="ph">{c.hint}</span>}
            </li>
          ))}
          {matches.length === 0 && <li className="off">No matches</li>}
        </ul>
        <div className="palette-f">
          <kbd>↑</kbd>
          <kbd>↓</kbd> choose · <kbd>↵</kbd> run · <kbd>Esc</kbd> close · STOP stays at the top right
        </div>
      </div>
    </div>
  );
}
