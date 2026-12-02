import { useEffect, useRef, useState, type ReactNode } from "react";
import { useStore } from "../../store.ts";
import { currentLayout, DEFAULT_LAYOUTS, LIMITS, patchLayout, revealPane, useUi, type Layout } from "../../ui.ts";
import { fmt3 } from "../../util.ts";
import { BedCanvas } from "../bed/BedCanvas.tsx";
import { BedControls } from "../bed/BedControls.tsx";
import { CopilotBody, CopilotHeader } from "../copilot/CopilotPanel.tsx";
import { InstrumentBody } from "../instrument/Instrument.tsx";
import { JobStrip, PartDrawer } from "../job/JobStrip.tsx";
import { OtherBody, OtherTabsHeader, OtherTools, SPLIT_MIN, useShownTabs } from "../other/OtherPane.tsx";
import { SheetHost } from "./Overlays.tsx";
import { Pane } from "./Pane.tsx";
import { Splitter } from "./Splitter.tsx";
import type { ViewportMode } from "./useViewport.ts";
import { TAB_LABEL } from "../../ui.ts";

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

function InstrumentRail() {
  const z = useStore((s) => s.status?.wpos.z);
  const st = useStore((s) => s.status?.state);
  return (
    <>
      Z {fmt3(z)} · {st?.toUpperCase() ?? "---"}
    </>
  );
}

function BedRail() {
  const w = useStore((s) => s.status?.wpos);
  return <>X {fmt3(w?.x)} Y {fmt3(w?.y)}</>;
}

function CopilotRail() {
  const unread = useUi((s) => s.copilotUnread);
  const running = useStore((s) => s.turnRunning);
  return (
    <>
      {unread && <span className="unread" aria-label="unread messages" />}
      {running ? "thinking…" : unread ? "new message" : ""}
    </>
  );
}

/** Marks Copilot unread when an assistant message arrives while it isn't visible. */
export function useCopilotUnread(visible: boolean): void {
  const count = useStore((s) => s.messages.filter((m) => m.role === "assistant" || m.role === "plan").length);
  const prev = useRef(count);
  useEffect(() => {
    if (count > prev.current && !visible) useUi.setState({ copilotUnread: true });
    if (visible) useUi.setState({ copilotUnread: false });
    prev.current = count;
  }, [count, visible]);
}

interface Effective {
  railI: boolean;
  railBed: boolean;
  railRight: boolean;
  railCopilot: boolean;
  railOther: boolean;
}

function effective(l: Layout, focus: ReturnType<typeof useUi.getState>["focus"], tablet: boolean, tabletOpen: boolean): Effective {
  if (focus === "instrument") return { railI: false, railBed: true, railRight: true, railCopilot: false, railOther: false };
  if (focus === "bed") return { railI: true, railBed: false, railRight: true, railCopilot: false, railOther: false };
  if (focus === "copilot") return { railI: true, railBed: true, railRight: false, railCopilot: false, railOther: true };
  if (focus === "other") return { railI: true, railBed: true, railRight: false, railCopilot: true, railOther: false };
  return {
    railI: l.peekInstrument || (tablet && !tabletOpen),
    railBed: false,
    railRight: false,
    railCopilot: l.peekCopilot,
    railOther: l.peekOther && !l.peekCopilot,
  };
}

/** Desktop / tablet: Instrument | Bed | (Copilot over Other), with splitters, rails, focus and presets. */
export function Workspace({ mode }: { mode: ViewportMode }) {
  const preset = useUi((s) => s.preset);
  const l = useUi((s) => s.layouts[s.preset]);
  const sheet = useUi((s) => s.sheet !== undefined);
  // while a draft sheet covers Instrument + Bed, ignore focus (it would turn them into rails)
  const focus = useUi((s) => (sheet ? undefined : s.focus));
  const tabletOpen = useUi((s) => s.tabletInstrumentOpen);
  const { tab } = useShownTabs();
  const ws = useRef<HTMLElement>(null);
  const right = useRef<HTMLDivElement>(null);
  const [wsWidth, setWsWidth] = useState(1400);
  const e = effective(l, focus, mode === "tablet", tabletOpen);
  useCopilotUnread(!e.railRight && !e.railCopilot);

  useEffect(() => {
    const el = ws.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWsWidth(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Fit saved sizes into the available width (the bed keeps at least bedMin).
  const rail = 44;
  const splitW = 6;
  const avail = wsWidth - 2 * splitW;
  let wi = e.railI ? rail : clamp(l.wi, LIMITS.wiMin, LIMITS.wiMax);
  let wr = e.railRight ? rail : clamp(l.wr, LIMITS.wrMin, LIMITS.wrMax);
  if (!e.railBed && !e.railRight && !e.railI) {
    const over = wi + wr + LIMITS.bedMin - avail;
    if (over > 0) {
      const cut = Math.min(over, wr - LIMITS.wrMin);
      wr -= cut;
      wi = Math.max(LIMITS.wiMin, wi - (over - cut));
    }
  }
  const cols = [
    focus === "instrument" ? "minmax(0,1fr)" : `${wi}px`,
    `${splitW}px`,
    e.railBed ? `${rail}px` : "minmax(0,1fr)",
    `${splitW}px`,
    e.railBed && !e.railRight ? "minmax(0,1fr)" : `${wr}px`,
  ];
  const rows = e.railCopilot ? "38px 0 minmax(0,1fr)" : e.railOther ? "minmax(0,1fr) 0 38px" : `minmax(0,${l.rc}fr) 6px minmax(0,${1 - l.rc}fr)`;
  const canDragI = !e.railI && !e.railBed && focus === undefined;
  const canDragR = !e.railRight && !e.railBed && focus === undefined;

  const dragI = (x: number) => {
    const r = ws.current?.getBoundingClientRect();
    if (r) patchLayout({ wi: clamp(x - r.left, LIMITS.wiMin, Math.min(LIMITS.wiMax, avail - wr - LIMITS.bedMin)) });
  };
  const dragR = (x: number) => {
    const r = ws.current?.getBoundingClientRect();
    if (r) patchLayout({ wr: clamp(r.right - x, LIMITS.wrMin, Math.min(LIMITS.wrMax, avail - wi - LIMITS.bedMin)) });
  };
  const dragRow = (_x: number, y: number) => {
    const r = right.current?.getBoundingClientRect();
    if (r && r.height > 0) patchLayout({ rc: clamp((y - r.top) / r.height, LIMITS.rcMin, LIMITS.rcMax) });
  };

  const openI = () => {
    if (focus !== undefined) useUi.setState({ focus: undefined });
    patchLayout({ peekInstrument: false });
    revealPane("instrument");
  };
  const unfocus = () => useUi.setState({ focus: undefined });

  const splitterI = (
    <Splitter
      orientation="vertical"
      label="Resize Instrument"
      value={wi}
      min={LIMITS.wiMin}
      max={LIMITS.wiMax}
      onDrag={dragI}
      onNudge={(d) => patchLayout({ wi: clamp(currentLayout().wi + d * 16, LIMITS.wiMin, LIMITS.wiMax) })}
      onReset={() => patchLayout({ wi: DEFAULT_LAYOUTS[preset].wi })}
    />
  );
  const splitterR = (
    <Splitter
      orientation="vertical"
      label="Resize Copilot column"
      value={wr}
      min={LIMITS.wrMin}
      max={LIMITS.wrMax}
      onDrag={dragR}
      onNudge={(d) => patchLayout({ wr: clamp(currentLayout().wr - d * 16, LIMITS.wrMin, LIMITS.wrMax) })}
      onReset={() => patchLayout({ wr: DEFAULT_LAYOUTS[preset].wr })}
    />
  );

  let rightCol: ReactNode;
  if (e.railRight) {
    rightCol = (
      <section className="pane rail rail-v pane-right" aria-label="Copilot and tools (collapsed)">
        <button className="railbtn" onClick={unfocus} aria-label="Open Copilot" title="Open Copilot">
          <span className="rt">COPILOT</span>
          <span className="rmini"><CopilotRail /></span>
        </button>
        <button className="railbtn" onClick={unfocus} aria-label={`Open ${TAB_LABEL[tab]}`} title={`Open ${TAB_LABEL[tab]}`}>
          <span className="rt">{TAB_LABEL[tab].toUpperCase()}</span>
        </button>
      </section>
    );
  } else {
    rightCol = (
      <div className="right" ref={right} style={{ gridTemplateRows: rows }}>
        <Pane
          id="copilot"
          title="Copilot"
          extra={<CopilotHeader />}
          rail={e.railCopilot ? "h" : undefined}
          railContent={<CopilotRail />}
          onOpenRail={() => (focus ? unfocus() : patchLayout({ peekCopilot: false }))}
          onCollapse={focus === undefined && !e.railOther ? () => patchLayout({ peekCopilot: true }) : undefined}
          collapseIcon="down"
          bodyClass="copilot-body"
        >
          <CopilotBody />
        </Pane>
        {e.railCopilot || e.railOther ? (
          <div />
        ) : (
          <Splitter
            orientation="horizontal"
            label="Resize Copilot and tools"
            value={l.rc * 100}
            min={LIMITS.rcMin * 100}
            max={LIMITS.rcMax * 100}
            onDrag={dragRow}
            onNudge={(d) => patchLayout({ rc: clamp(currentLayout().rc + d * 0.04, LIMITS.rcMin, LIMITS.rcMax) })}
            onReset={() => patchLayout({ rc: DEFAULT_LAYOUTS[preset].rc })}
          />
        )}
        <Pane
          id="other"
          title={TAB_LABEL[tab]}
          extra={<OtherTabsHeader wide={wr >= SPLIT_MIN || focus === "other"} />}
          tools={<OtherTools wide={wr >= SPLIT_MIN || focus === "other"} />}
          rail={e.railOther ? "h" : undefined}
          railContent={null}
          onOpenRail={() => (focus ? unfocus() : patchLayout({ peekOther: false }))}
          onCollapse={focus === undefined && !e.railCopilot ? () => patchLayout({ peekOther: true }) : undefined}
          collapseIcon="down"
          bodyClass="other-body"
        >
          <OtherBody />
        </Pane>
      </div>
    );
  }

  return (
    <main className={`ws mode-${mode} ${focus ? `focus-${focus}` : ""}`} ref={ws} style={{ gridTemplateColumns: cols.join(" ") }}>
      <Pane
        id="instrument"
        title="Instrument"
        rail={e.railI ? "v" : undefined}
        railContent={<InstrumentRail />}
        onOpenRail={openI}
        onCollapse={focus === undefined ? () => (mode === "tablet" ? useUi.setState({ tabletInstrumentOpen: false }) : patchLayout({ peekInstrument: true })) : undefined}
        bodyClass={`instrument-body ${focus === "instrument" ? "wide" : ""}`}
      >
        <InstrumentBody />
      </Pane>
      {canDragI ? splitterI : <div className="split-gap" />}
      {e.railBed ? (
        <Pane id="bed" title="Bed" rail="v" railContent={<BedRail />} onOpenRail={unfocus}>
          {null}
        </Pane>
      ) : (
        <div className="centre">
          <JobStrip />
          <Pane id="bed" title="Bed" extra={<BedControls />} bodyClass="bed-body">
            <BedCanvas />
          </Pane>
          <PartDrawer />
        </div>
      )}
      {canDragR ? splitterR : <div className="split-gap" />}
      {rightCol}
      <SheetHost right={wr + splitW} phone={false} />
    </main>
  );
}
