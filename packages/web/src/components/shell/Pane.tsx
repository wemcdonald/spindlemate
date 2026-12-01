import type { ReactNode } from "react";
import { toggleFocus, useUi, type PaneId } from "../../ui.ts";
import { Icon } from "./icons.tsx";

/**
 * A workspace region: header (title, extra controls, focus ⤢) + scrolling body. Double-click the
 * header to focus. When `rail` is set the pane is drawn as a live peek rail instead.
 */
export function Pane(props: {
  id: PaneId;
  title: string;
  /** subtitle next to the title */
  sub?: ReactNode;
  /** controls in the header (tabs, view toggles) */
  extra?: ReactNode;
  /** extra header buttons before focus */
  tools?: ReactNode;
  /** optional collapse-to-rail control */
  onCollapse?: (() => void) | undefined;
  collapseIcon?: "left" | "down";
  /** draw as a rail: "v" vertical strip, "h" horizontal header strip */
  rail?: "v" | "h" | undefined;
  railContent?: ReactNode;
  onOpenRail?: () => void;
  bodyClass?: string;
  noFocus?: boolean;
  children: ReactNode;
}) {
  const focus = useUi((s) => s.focus);
  const focused = focus === props.id;
  if (props.rail) {
    return (
      <section className={`pane rail rail-${props.rail} pane-${props.id}`} aria-label={`${props.title} (collapsed)`}>
        <button className="railbtn" onClick={props.onOpenRail} aria-label={`Open ${props.title}`} title={`Open ${props.title}`}>
          {props.rail === "v" ? <Icon.expandRight /> : <Icon.collapseDown />}
          <span className="rt">{props.title}</span>
          <span className="rmini">{props.railContent}</span>
        </button>
      </section>
    );
  }
  return (
    <section className={`pane pane-${props.id} ${focused ? "focused" : ""}`} aria-label={props.title}>
      <div
        className="pane-h"
        onDoubleClick={(e) => {
          if (props.noFocus) return;
          // ignore double-clicks on controls inside the header
          if ((e.target as HTMLElement).closest("button, input, select, a, [role=tab]")) return;
          toggleFocus(props.id);
        }}
      >
        <span className="t">{props.title}</span>
        {props.sub !== undefined && <span className="pane-sub">{props.sub}</span>}
        {props.extra}
        <div className="tools">
          {props.tools}
          {props.onCollapse && (
            <button onClick={props.onCollapse} aria-label={`Collapse ${props.title}`} title="Collapse">
              {props.collapseIcon === "down" ? <Icon.collapseDown /> : <Icon.collapseLeft />}
            </button>
          )}
          {!props.noFocus && (
            <button onClick={() => toggleFocus(props.id)} aria-label={focused ? `Restore layout` : `Focus ${props.title}`} aria-pressed={focused} title={focused ? "Restore (double-click header)" : "Focus (double-click header)"}>
              {focused ? <Icon.unfocus /> : <Icon.focus />}
            </button>
          )}
        </div>
      </div>
      <div className={`body ${props.bodyClass ?? ""}`}>{props.children}</div>
    </section>
  );
}
