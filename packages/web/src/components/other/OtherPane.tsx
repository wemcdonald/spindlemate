import { useCuttingTools } from "../../cuttingTools.ts";
import { ToolList } from "../tools/ToolList.tsx";
import type { ReactNode } from "react";
import { useProjectStore } from "../../projectStore.ts";
import { availableTabs, openTab, patchLayout, stripTabs, TAB_LABEL, useUi, visibleTab, type OtherTab } from "../../ui.ts";
import { PartView } from "../part/PartView.tsx";
import { Icon } from "../shell/icons.tsx";
import { CameraPanel } from "./CameraPanel.tsx";
import { FilesPanel } from "./FilesPanel.tsx";
import { Journal } from "./Journal.tsx";
import { ProbingPanel } from "./ProbingPanel.tsx";

/** Right-column width (px) from which Other can show two tabs side by side. */
export const SPLIT_MIN = 600;

/** The Part tab: follows a section asked for elsewhere (remounts on each ask). */
function PartTab() {
  const ps = useUi((s) => s.partSection);
  return <PartView key={ps?.n ?? 0} section={ps?.section} />;
}

export function TabContent({ tab }: { tab: OtherTab }): ReactNode {
  switch (tab) {
    case "journal":
      return <Journal key="journal" mode="journal" />;
    case "console":
      return <Journal key="console" mode="console" />;
    case "files":
      return <FilesPanel />;
    case "tools":
      return <ToolList compact />;
    case "probe":
      return <ProbingPanel />;
    case "camera":
      return <CameraPanel />;
    case "part":
      return <PartTab />;
  }
}

/** The shown tab and split, with "part" dropped while no Part is open. */
export function useShownTabs(): { tab: OtherTab; split: OtherTab | undefined; partOpen: boolean } {
  const partOpen = useProjectStore((s) => s.openPartId !== undefined);
  const tab = visibleTab(useUi((s) => s.layout.tab), partOpen);
  const split0 = useUi((s) => s.layout.split);
  const split = split0 === undefined || split0 === tab || (split0 === "part" && !partOpen) ? undefined : split0;
  return { tab, split, partOpen };
}

/** Pick a tab: a click on the split's tab swaps it into the main slot. */
function choose(t: OtherTab, tab: OtherTab, split: OtherTab | undefined): void {
  patchLayout(split === t ? { split: tab, tab: t } : { tab: t });
}

/** Each side tab's icon: on the strip, and alone on the collapsed strip and narrow columns. */
export const TAB_ICON: Record<OtherTab, () => JSX.Element> = {
  part: Icon.part,
  files: Icon.file,
  console: Icon.terminal,
  journal: Icon.journal,
  tools: Icon.cutter,
  probe: Icon.probe,
  camera: Icon.camera,
};

/**
 * Tab strip for the Other pane header: Part first while one is open, then Files, Console, Journal,
 * Tools, Probe and Camera. In a narrow column the tabs you aren't on shrink to their icons.
 */
export function OtherTabsHeader({ wide }: { wide: boolean }) {
  const { tab, split: split0, partOpen } = useShownTabs();
  const split = wide ? split0 : undefined;
  return (
    <div className="tabs" role="tablist" aria-label="Panels">
      {stripTabs(partOpen).map((t) => {
        const Ico = TAB_ICON[t];
        return (
          <button
            key={t}
            role="tab"
            aria-selected={tab === t}
            title={split === t ? `Swap ${TAB_LABEL[t]} into the main slot` : `Show ${TAB_LABEL[t]}`}
            className={`tab ${tab === t ? "on" : ""} ${split === t ? "on2" : ""} ${t === "part" ? "part-tab" : ""}`}
            onClick={() => choose(t, tab, split)}
          >
            <Ico />
            <span className="tab-l">{TAB_LABEL[t]}</span>
            {t === "tools" && <ToolsOut />}
          </button>
        );
      })}
    </div>
  );
}

/**
 * The collapsed Other pane: every tab as a button (icon and name), so the strip reads as the
 * whole tool group, not just the tab that was showing. A click opens the pane on that tab.
 */
export function RailTabs() {
  const { tab, partOpen } = useShownTabs();
  return (
    <>
      {stripTabs(partOpen).map((t) => {
        const Ico = TAB_ICON[t];
        return (
          <button key={t} className={`rtab ${tab === t ? "on" : ""} ${t === "part" ? "part-tab" : ""}`} onClick={() => openTab(t)} title={`Open ${TAB_LABEL[t]}`}>
            <Ico />
            <span className="rtab-l">{TAB_LABEL[t]}</span>
            {t === "tools" && <ToolsOut />}
          </button>
        );
      })}
    </>
  );
}

export function OtherTools({ wide }: { wide: boolean }) {
  const { tab, split } = useShownTabs();
  if (!wide) return null;
  const pick: OtherTab = tab === "console" ? "files" : "console";
  return (
    <button
      onClick={() => patchLayout({ split: split === undefined ? pick : undefined })}
      aria-pressed={split !== undefined}
      aria-label={split ? "Close split view" : "Split: show two tools side by side"}
      title={split ? "Close split" : "Split: two tools side by side"}
    >
      <Icon.split />
    </button>
  );
}

/** "2 out" on the Tools tab when tools have run out. */
function ToolsOut() {
  const out = useCuttingTools((s) => s.tools?.filter((t) => t.count === 0).length ?? 0);
  return out > 0 ? <em className="tab-badge" title={`${out} of your cutting tools ${out === 1 ? "is" : "are"} out`}>{out} out</em> : null;
}

/** Body of the Other pane: the active tab, or two side by side when split (wide screens only). */
export function OtherBody({ forceSingle }: { forceSingle?: boolean }) {
  const { tab, split, partOpen } = useShownTabs();
  const wr = useUi((s) => s.layout.wr);
  const focus = useUi((s) => s.focus);
  const wide = !forceSingle && (wr >= SPLIT_MIN || focus === "other");
  if (!wide || split === undefined) {
    return (
      <div className="tabbody">
        <TabContent tab={tab} />
      </div>
    );
  }
  return (
    <div className="splitbody">
      <div className="tabbody">
        <TabContent tab={tab} />
      </div>
      <div className="tabbody second">
        <div className="second-h">
          <select aria-label="Second tool" title="Tool shown in the second pane" value={split} onChange={(e) => patchLayout({ split: e.target.value as OtherTab })}>
            {availableTabs(partOpen)
              .filter((t) => t !== tab)
              .map((t) => (
                <option key={t} value={t}>
                  {TAB_LABEL[t]}
                </option>
              ))}
          </select>
          <button className="link" onClick={() => patchLayout({ split: undefined })} aria-label="Close split view" title="Close split view">
            <Icon.close />
          </button>
        </div>
        <div className="second-b">
          <TabContent tab={split} />
        </div>
      </div>
    </div>
  );
}
