import { useEffect, useRef, useState, type ReactNode } from "react";
import { useStore } from "../../store.ts";
import { currentLayout, DEFAULT_LAYOUT, LIMITS, patchLayout, revealPane, useUi, type Layout } from "../../ui.ts";
import { fmt3 } from "../../util.ts";
import { BedCanvas } from "../bed/BedCanvas.tsx";
import { BedControls } from "../bed/BedControls.tsx";
import { CopilotBody, CopilotHeader } from "../copilot/CopilotPanel.tsx";
import { InstrumentBody } from "../instrument/Instrument.tsx";
import { PartDrawer } from "../job/JobStrip.tsx";
import { OtherBody, OtherTabsHeader, OtherTools, RailTabs, SPLIT_MIN } from "../other/OtherPane.tsx";
import { useNativeScreen } from "../../nativeApp.ts";
import { isPlanPending } from "../../plans.ts";
import { Icon } from "./icons.tsx";
import { SheetHost } from "./Overlays.tsx";
import { Pane } from "./Pane.tsx";
import { Splitter } from "./Splitter.tsx";
import type { ViewportMode } from "./useViewport.ts";

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

function InstrumentRail() {
  const z = useStore((s) => s.status?.wpos.z);
  const st = useStore((s) => s.status?.state);
  return (
    <span className="rstat">
      Z {fmt3(z)} · {st?.toUpperCase() ?? "---"}
    </span>
  );
}

function BedRail() {
  const w = useStore((s) => s.status?.wpos);
  return (
    <span className="rstat">
      X {fmt3(w?.x)} Y {fmt3(w?.y)}
    </span>
  );
}

/** Copilot's one-line status when collapsed: thinking, a plan waiting, or the last thing said. */
function CopilotRail({ short }: { short?: boolean }) {
  const unread = useUi((s) => s.copilotUnread);
  const running = useStore((s) => s.turnRunning);
  const waiting = useStore((s) => Object.values(s.plans).some((p) => p.status === "proposed"));
  const active = useStore((s) => Object.values(s.plans).some((p) => p.status !== "proposed" && isPlanPending(p)));
  const count = useStore((s) => s.messages.filter((m) => m.role === "user" || m.role === "assistant").length);
  const last = useStore((s) => {
    for (let i = s.messages.length - 1; i >= 0; i--) {
      const m = s.messages[i];
      if (m && (m.role === "assistant" || m.role === "user")) return `${m.role === "user" ? "You: " : ""}${m.text.replace(/\s+/g, " ").trim()}`;
    }
    return undefined;
  });
  const state = running ? "thinking…" : waiting ? "plan waiting for you" : active ? "plan running" : unread ? "new message" : undefined;
  let text: string;
  if (short) text = state ?? (count > 0 ? `${count} msg` : "");
  else {
    const parts = [count > 0 ? `${count} message${count === 1 ? "" : "s"}` : "No messages yet", state ?? last];
    text = parts.filter(Boolean).join(" · ");
  }
  return (
    <>
      {(unread || waiting) && <span className="unread" aria-label={waiting ? "plan waiting" : "unread messages"} />}
      <span className="rstat">{text}</span>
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

/** Desktop / tablet: Instrument | Bed | (Copilot over Other), with splitters, rails and focus. */
export function Workspace({ mode }: { mode: ViewportMode }) {
  const l = useUi((s) => s.layout);
  const sheet = useUi((s) => s.sheet !== undefined);
  // while a draft sheet covers Instrument + Bed, ignore focus (it would turn them into rails)
  const focus = useUi((s) => (sheet ? undefined : s.focus));
  const tabletOpen = useUi((s) => s.tabletInstrumentOpen);
  const ws = useRef<HTMLElement>(null);
  const right = useRef<HTMLDivElement>(null);
  const [wsWidth, setWsWidth] = useState(1400);
  const fold = useNativeScreen()?.fold;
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
  // Partly folded like a book: the gap beside the right column is the fold, so no pane crosses it.
  const box = ws.current?.getBoundingClientRect();
  const crease = fold && box && fold.height > fold.width && !e.railBed && !e.railRight && fold.x - box.left > LIMITS.bedMin && box.right - fold.x - fold.width > LIMITS.wrMin ? fold : undefined;
  if (crease && box) {
    wr = Math.round(box.right - crease.x - crease.width);
    if (!e.railI) wi = LIMITS.wiMin;
  }
  const cols = [
    focus === "instrument" ? "minmax(0,1fr)" : `${wi}px`,
    `${splitW}px`,
    e.railBed ? `${rail}px` : "minmax(0,1fr)",
    `${crease ? Math.round(crease.width) : splitW}px`,
    e.railBed && !e.railRight ? "minmax(0,1fr)" : `${wr}px`,
  ];
  const rows = e.railCopilot ? "38px 0 minmax(0,1fr)" : e.railOther ? "minmax(0,1fr) 0 38px" : `minmax(0,${l.rc}fr) 6px minmax(0,${1 - l.rc}fr)`;
  const canDragI = !e.railI && !e.railBed && focus === undefined;
  const canDragR = !crease && !e.railRight && !e.railBed && focus === undefined;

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
      onReset={() => patchLayout({ wi: DEFAULT_LAYOUT.wi })}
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
      onReset={() => patchLayout({ wr: DEFAULT_LAYOUT.wr })}
    />
  );

  let rightCol: ReactNode;
  if (e.railRight) {
    // the whole right column collapsed (Instrument or Bed focused): Copilot above the tool group
    rightCol = (
      <div className="right-rail">
        <Pane id="copilot" title="Copilot" icon={<Icon.chat />} rail="v" railContent={<CopilotRail short />} onOpenRail={unfocus}>
          {null}
        </Pane>
        <Pane id="other" title="Panels" rail="v" railItems={<RailTabs />} onOpenRail={unfocus}>
          {null}
        </Pane>
      </div>
    );
  } else {
    rightCol = (
      <div className="right" ref={right} style={{ gridTemplateRows: rows }}>
        <Pane
          id="copilot"
          title="Copilot"
          icon={<Icon.chat />}
          extra={<CopilotHeader />}
          rail={e.railCopilot ? "h" : undefined}
          railContent={<CopilotRail />}
          expandIcon="down"
          onOpenRail={() => (focus ? unfocus() : patchLayout({ peekCopilot: false }))}
          onCollapse={focus === undefined && !e.railOther ? () => patchLayout({ peekCopilot: true }) : undefined}
          collapseIcon="up"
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
            onReset={() => patchLayout({ rc: DEFAULT_LAYOUT.rc })}
          />
        )}
        <Pane
          id="other"
          title="Panels"
          extra={<OtherTabsHeader wide={wr >= SPLIT_MIN || focus === "other"} />}
          tools={<OtherTools wide={wr >= SPLIT_MIN || focus === "other"} />}
          rail={e.railOther ? "h" : undefined}
          railItems={<RailTabs />}
          expandIcon="up"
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
        icon={<Icon.machine />}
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
        <Pane id="bed" title="Bed" icon={<Icon.bed />} rail="v" railContent={<BedRail />} onOpenRail={unfocus}>
          {null}
        </Pane>
      ) : (
        <div className="centre">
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
