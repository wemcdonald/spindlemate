import { workOriginName } from "@spindlemate/protocol";
import { useCallback, useEffect, useRef, useState } from "react";
import { useLive } from "../../live.ts";
import { toNative } from "../../nativeApp.ts";
import { useStore } from "../../store.ts";
import { closeSettings, useUi, type MobileTab } from "../../ui.ts";
import { fmt3 } from "../../util.ts";
import { BedCanvas } from "../bed/BedCanvas.tsx";
import { BedControls } from "../bed/BedControls.tsx";
import { CopilotBody, CopilotHeader } from "../copilot/CopilotPanel.tsx";
import { InstrumentBody } from "../instrument/Instrument.tsx";
import { Jog } from "../instrument/Jog.tsx";
import { GoToButton, MoveBy } from "../instrument/Moves.tsx";
import { JobCard } from "../job/JobStrip.tsx";
import { OtherBody, OtherTabsHeader } from "../other/OtherPane.tsx";
import { Icon } from "./icons.tsx";
import { useSwipe } from "./useSwipe.ts";
import { SheetHost } from "./Overlays.tsx";
import { Band, StopButton } from "./TopBar.tsx";
import { useCopilotUnread } from "./Workspace.tsx";

/** Bed bottom sheet: XYZ at a glance; swipe up (or tap) for a jog pad over the bed. */
function BedSheet() {
  const open = useUi((s) => s.sheetOpen);
  const w = useStore((s) => s.status?.wpos);
  const tool = useStore((s) => s.toolState?.tool ?? s.status?.tool?.number);
  const wcs = useStore((s) => s.activeWcs) ?? "G54";
  const live = useLive();
  const start = useRef<{ x: number; y: number } | undefined>(undefined);
  const set = (v: boolean) => useUi.setState({ sheetOpen: v });
  return (
    <div className={`bed-sheet ${open ? "open" : ""} ${live.level !== "live" ? "stale" : ""}`}>
      <button
        className="sheet-grab"
        aria-expanded={open}
        aria-label={open ? "Hide jog pad" : "Show jog pad"}
        title={open ? "Hide jog pad (swipe down)" : "Show jog pad (swipe up)"}
        onPointerDown={(e) => (start.current = { x: e.clientX, y: e.clientY })}
        onPointerCancel={() => (start.current = undefined)}
        onPointerUp={(e) => {
          const s0 = start.current;
          start.current = undefined;
          if (s0 === undefined) return;
          const dx = e.clientX - s0.x;
          const dy = e.clientY - s0.y;
          if (Math.abs(dx) > 10 && Math.abs(dx) > Math.abs(dy)) return; // a swipe to another section
          if (dy < -24) set(true);
          else if (dy > 24) set(false);
          else set(!open);
        }}
      >
        <span className="grab" aria-hidden="true" />
        <span className="r mono">
          <span>X {fmt3(w?.x)}</span>
          <span>Y {fmt3(w?.y)}</span>
          <span>Z {fmt3(w?.z)}</span>
        </span>
        <span className="r sub">
          <span>
            {tool !== undefined ? `T${tool}` : "T?"} · {workOriginName(wcs)}
            {live.level !== "live" ? ` · ${live.seen ?? ""}` : ""}
          </span>
          <span>{open ? "swipe down to close" : "swipe up for jog"}</span>
        </span>
      </button>
      {open && (
        <>
          <Jog compact />
          <div className="phone-moves">
            <MoveBy />
            <GoToButton />
          </div>
        </>
      )}
    </div>
  );
}

/** In swipe order: the machine and the chat are one swipe apart. */
const NAV: [MobileTab, string, () => JSX.Element][] = [
  ["machine", "Machine", Icon.machine],
  ["copilot", "Copilot", Icon.chat],
  ["bed", "Bed", Icon.bed],
  ["more", "More", Icon.more],
];

/** Phone (<820 px, or a phone on its side): one section at a time; STOP is in the Now bar line or the rail. */
export function PhoneMain() {
  const m = useUi((s) => s.mobile);
  useCopilotUnread(m === "copilot");
  const main = useRef<HTMLElement>(null);
  useSwipe(
    main,
    useCallback((dir) => {
      const to = NAV[NAV.findIndex(([id]) => id === useUi.getState().mobile) + dir];
      if (!to) return false;
      useUi.setState({ mobile: to[0] });
      toNative({ type: "haptic" });
      return true;
    }, []),
  );
  return (
    <>
      <main className={`phone-main m-${m}`} ref={main}>
        {m === "machine" && (
          <section className="pane pane-instrument" aria-label="Machine">
            <div className="body instrument-body">
              <JobCard />
              <InstrumentBody />
            </div>
          </section>
        )}
        {m === "bed" && (
          <section className="pane pane-bed" aria-label="Bed">
            <JobCard />
            <div className="pane-h">
              <span className="t">Bed</span>
              <BedControls />
            </div>
            <div className="body bed-body">
              <BedCanvas />
              <BedSheet />
            </div>
          </section>
        )}
        {m === "copilot" && (
          <section className="pane pane-copilot" aria-label="Copilot">
            <div className="pane-h">
              <span className="t">Copilot</span>
              <CopilotHeader />
            </div>
            <div className="body copilot-body">
              <CopilotBody />
            </div>
          </section>
        )}
        {m === "more" && (
          <section className="pane pane-other" aria-label="Panels">
            <div className="pane-h">
              <OtherTabsHeader wide={false} />
            </div>
            <div className="body other-body">
              <OtherBody forceSingle />
            </div>
          </section>
        )}
      </main>
      <SheetHost right={undefined} phone />
    </>
  );
}

/** The tabs show this long when the app opens, so you know they're there, and after you bring them up. */
const TABS_MS = 4000;

/**
 * The sections. Upright: a thin grip with a dot per section along the bottom; swipe it up or tap it
 * for the tabs, which leave again by themselves. As a rail (see useViewport): the machine's state at
 * the top and STOP at the foot.
 */
export function PhoneNav({ rail }: { rail: boolean }) {
  const m = useUi((s) => s.mobile);
  const settingsOpen = useUi((s) => s.settingsOpen);
  const unread = useUi((s) => s.copilotUnread);
  const [open, setOpen] = useState(true);
  const dock = useRef<HTMLDivElement>(null);
  const start = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (!open || rail) return;
    const t = setTimeout(() => setOpen(false), TABS_MS);
    const away = (e: Event) => {
      if (e.target instanceof Node && !dock.current?.contains(e.target)) setOpen(false);
    };
    document.addEventListener("pointerdown", away, true);
    return () => {
      clearTimeout(t);
      document.removeEventListener("pointerdown", away, true);
    };
  }, [open, rail]);
  const tabs = (
    <nav className={`mnav ${rail ? "rail" : ""}`} aria-label="Sections">
      {rail && <Band />}
      {NAV.map(([id, label, Ico]) => {
        const on = m === id && !settingsOpen;
        return (
          <button
            key={id}
            className={on ? "on" : ""}
            title={label}
            aria-label={label}
            aria-current={on ? "page" : undefined}
            onClick={() => {
              if (settingsOpen) closeSettings();
              useUi.setState({ mobile: id });
              setOpen(false);
            }}
          >
            <Ico />
            {!rail && <span className="mnav-l">{label}</span>}
            {id === "copilot" && unread && <span className="unread" aria-label="unread" />}
          </button>
        );
      })}
      {rail && <StopButton className="rstop" />}
    </nav>
  );
  if (rail) return tabs;
  return (
    <div className={`mnav-dock ${open ? "open" : ""}`} ref={dock}>
      <button
        className="mnav-grip"
        aria-expanded={open}
        aria-label={`Show sections (now: ${NAV.find(([id]) => id === m)?.[1] ?? ""})`}
        onPointerDown={(e) => (start.current = e.clientY)}
        onPointerMove={(e) => {
          if (start.current !== undefined && start.current - e.clientY > 10) setOpen(true);
        }}
        onPointerUp={() => (start.current = undefined)}
        onPointerCancel={() => (start.current = undefined)}
        onClick={() => setOpen(true)}
      >
        {NAV.map(([id]) => (
          <i key={id} className={`${id === m && !settingsOpen ? "on" : ""} ${id === "copilot" && unread ? "new" : ""}`} aria-hidden="true" />
        ))}
      </button>
      {tabs}
    </div>
  );
}
