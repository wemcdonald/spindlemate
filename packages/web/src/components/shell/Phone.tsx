import { workOriginName } from "@spindlemate/protocol";
import { useRef } from "react";
import { useLive } from "../../live.ts";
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
  const start = useRef<number | undefined>(undefined);
  const set = (v: boolean) => useUi.setState({ sheetOpen: v });
  return (
    <div className={`bed-sheet ${open ? "open" : ""} ${live.level !== "live" ? "stale" : ""}`}>
      <button
        className="sheet-grab"
        aria-expanded={open}
        aria-label={open ? "Hide jog pad" : "Show jog pad"}
        title={open ? "Hide jog pad (swipe down)" : "Show jog pad (swipe up)"}
        onPointerDown={(e) => (start.current = e.clientY)}
        onPointerUp={(e) => {
          const s0 = start.current;
          start.current = undefined;
          if (s0 === undefined) return;
          const dy = e.clientY - s0;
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

const NAV: [MobileTab, string, () => JSX.Element][] = [
  ["machine", "Machine", Icon.machine],
  ["bed", "Bed", Icon.bed],
  ["copilot", "Copilot", Icon.chat],
  ["more", "More", Icon.more],
];

/** Phone (<820 px, or a phone on its side): one section at a time; STOP is in the Now bar line or the rail. */
export function PhoneMain() {
  const m = useUi((s) => s.mobile);
  useCopilotUnread(m === "copilot");
  return (
    <>
      <main className={`phone-main m-${m}`}>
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

/**
 * The sections, as icons along the bottom (they slide away while a page scrolls down, and while the
 * keyboard is up), or on its side as a rail down the left with the machine's state at the top and
 * STOP at the foot.
 */
export function PhoneNav({ landscape }: { landscape: boolean }) {
  const m = useUi((s) => s.mobile);
  const settingsOpen = useUi((s) => s.settingsOpen);
  const unread = useUi((s) => s.copilotUnread);
  return (
    <nav className={`mnav ${landscape ? "rail" : ""}`} aria-label="Sections">
      {landscape && <Band />}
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
            }}
          >
            <Ico />
            {id === "copilot" && unread && <span className="unread" aria-label="unread" />}
          </button>
        );
      })}
      {landscape && <StopButton className="rstop" />}
    </nav>
  );
}
