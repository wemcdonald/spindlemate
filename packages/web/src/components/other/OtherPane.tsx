import type { ReactNode } from "react";
import { OTHER_TABS, patchLayout, TAB_LABEL, useUi, type OtherTab } from "../../ui.ts";
import { PartPanel } from "../run/PartPanel.tsx";
import { RunPanel } from "../run/RunPanel.tsx";
import { SetupPanel } from "../run/SetupPanel.tsx";
import { Icon } from "../shell/icons.tsx";
import { CameraPanel } from "./CameraPanel.tsx";
import { FilesPanel } from "./FilesPanel.tsx";
import { Journal } from "./Journal.tsx";
import { ProbingPanel } from "./ProbingPanel.tsx";
import { SettingsPanel } from "./SettingsPanel.tsx";

/** Right-column width (px) from which Other can show two tabs side by side. */
export const SPLIT_MIN = 600;

export function TabContent({ tab }: { tab: OtherTab }): ReactNode {
  switch (tab) {
    case "journal":
      return <Journal key="journal" mode="journal" />;
    case "console":
      return <Journal key="console" mode="console" />;
    case "files":
      return <FilesPanel />;
    case "probe":
      return <ProbingPanel />;
    case "camera":
      return <CameraPanel />;
    case "setup":
      return <SetupPanel />;
    case "run":
      return <RunPanel />;
    case "part":
      return <PartPanel />;
    case "settings":
      return <SettingsPanel />;
  }
}

/** Tab strip for the Other pane header. */
export function OtherTabsHeader({ wide }: { wide: boolean }) {
  const tab = useUi((s) => s.layouts[s.preset].tab);
  const split = useUi((s) => s.layouts[s.preset].split);
  const showSplit = wide && split !== undefined;
  return (
    <div className="tabs" role="tablist" aria-label="Tools">
      {OTHER_TABS.map((t) => (
        <button
          key={t}
          role="tab"
          aria-selected={tab === t}
          title={showSplit && split === t ? `Swap ${TAB_LABEL[t]} into the main slot` : `Show ${TAB_LABEL[t]}`}
          className={`tab ${tab === t ? "on" : ""} ${showSplit && split === t ? "on2" : ""}`}
          onClick={() => patchLayout(showSplit && split === t ? { split: tab, tab: t } : { tab: t })}
        >
          {TAB_LABEL[t]}
        </button>
      ))}
    </div>
  );
}

export function OtherTools({ wide }: { wide: boolean }) {
  const split = useUi((s) => s.layouts[s.preset].split);
  const tab = useUi((s) => s.layouts[s.preset].tab);
  if (!wide) return null;
  const pick: OtherTab = tab === "camera" ? "files" : "camera";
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

/** Body of the Other pane: the active tab, or two side by side when split (wide screens only). */
export function OtherBody({ forceSingle }: { forceSingle?: boolean }) {
  const tab = useUi((s) => s.layouts[s.preset].tab);
  const split = useUi((s) => s.layouts[s.preset].split);
  const wr = useUi((s) => s.layouts[s.preset].wr);
  const focus = useUi((s) => s.focus);
  const wide = !forceSingle && (wr >= SPLIT_MIN || focus === "other");
  if (!wide || split === undefined || split === tab) {
    return <div className="tabbody"><TabContent tab={tab} /></div>;
  }
  return (
    <div className="splitbody">
      <div className="tabbody"><TabContent tab={tab} /></div>
      <div className="tabbody second">
        <div className="second-h">
          <select aria-label="Second tool" title="Tool shown in the second pane" value={split} onChange={(e) => patchLayout({ split: e.target.value as OtherTab })}>
            {OTHER_TABS.filter((t) => t !== tab).map((t) => (
              <option key={t} value={t}>
                {TAB_LABEL[t]}
              </option>
            ))}
          </select>
          <button className="link" onClick={() => patchLayout({ split: undefined })} aria-label="Close split view" title="Close split view">
            <Icon.close />
          </button>
        </div>
        <div className="second-b"><TabContent tab={split} /></div>
      </div>
    </div>
  );
}
