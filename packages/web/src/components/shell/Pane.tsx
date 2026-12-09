import type { ReactNode } from "react";
import { toggleFocus, useUi, type PaneId } from "../../ui.ts";
import { Icon } from "./icons.tsx";

/**
 * A workspace region: header (title, extra controls, focus ⤢) + scrolling body. Double-click the
 * header to focus. When `rail` is set the pane is drawn collapsed: a strip that says what it is
 * (icon and name), how it is doing (`railContent`, one line), any shortcuts into it (`railItems`)
 * and an explicit expand button. Every pane collapses the same way.
 */
export function Pane(props: {
  id: PaneId;
  title: string;
  /** icon for the collapsed strip */
  icon?: ReactNode;
  /** subtitle next to the title */
  sub?: ReactNode;
  /** controls in the header (tabs, view toggles) */
  extra?: ReactNode;
  /** extra header buttons before focus */
  tools?: ReactNode;
  /** optional collapse-to-rail control */
  onCollapse?: (() => void) | undefined;
  collapseIcon?: "left" | "down" | "up";
  /** draw as a rail: "v" vertical strip, "h" horizontal header strip */
  rail?: "v" | "h" | undefined;
  /** one-line status shown on the collapsed strip */
  railContent?: ReactNode;
  /** buttons shown on the collapsed strip after the status (e.g. a pane's tabs) */
  railItems?: ReactNode;
  /** which way the strip opens: "down" (strip at the top), "up" (at the bottom), "right" (vertical) */
  expandIcon?: "down" | "up" | "right";
  onOpenRail?: () => void;
  bodyClass?: string;
  noFocus?: boolean;
  children: ReactNode;
}) {
  const focus = useUi((s) => s.focus);
  const focused = focus === props.id;
  if (props.rail) {
    const dir = props.expandIcon ?? (props.rail === "v" ? "right" : "down");
    const chev = dir === "right" ? <Icon.expandRight /> : dir === "up" ? <Icon.expandUp /> : <Icon.collapseDown />;
    const label = `Expand ${props.title}`;
    return (
      <section className={`pane rail rail-${props.rail} pane-${props.id}`} aria-label={`${props.title} (collapsed)`}>
        <button className="railbtn" onClick={props.onOpenRail} title={label}>
          {props.rail === "v" && <span className="rchev">{chev}</span>}
          {props.icon !== undefined && <span className="ricon">{props.icon}</span>}
          <span className="rt">{props.title}</span>
          {props.railContent !== undefined && props.railContent !== null && <span className="rmini">{props.railContent}</span>}
        </button>
        {props.railItems !== undefined && <div className="ritems">{props.railItems}</div>}
        {props.rail === "h" && (
          <button className="rexp" onClick={props.onOpenRail} aria-label={label} title={label}>
            {chev}
            <span>Show</span>
          </button>
        )}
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
              {props.collapseIcon === "down" ? <Icon.collapseDown /> : props.collapseIcon === "up" ? <Icon.expandUp /> : <Icon.collapseLeft />}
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
