import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { sideInsets } from "./useViewport.ts";

/**
 * Close on a pointer press outside `inside` elements, or on Escape. Escape is marked handled
 * (preventDefault) so the app-wide Esc = feed hold binding skips it.
 */
export function useDismiss(open: boolean, inside: RefObject<HTMLElement | null>[], onClose: () => void): void {
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node | null;
      if (t && inside.some((r) => r.current?.contains(t))) return;
      close.current();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      e.preventDefault();
      close.current();
    };
    document.addEventListener("pointerdown", onDown);
    // capture: a popover closes before a panel under it sees the same Escape
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey, true);
    };
    // `inside` is a list of stable refs
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
}

function typing(t: EventTarget | null): boolean {
  if (!(t instanceof HTMLElement)) return false;
  return t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable;
}

/**
 * While `active`, Escape (not while typing in a field) runs `fn`, marked handled so the app-wide
 * Esc = feed hold binding skips it. For panels and sheets; popovers use useDismiss.
 */
export function useEscape(active: boolean, fn: () => void): void {
  const cb = useRef(fn);
  cb.current = fn;
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || typing(e.target)) return;
      e.preventDefault();
      cb.current();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [active]);
}

/** How tall the panel would be with nothing cut off. */
const naturalHeight = (el: HTMLElement | null): number => (el ? el.scrollHeight + (el.offsetHeight - el.clientHeight) : 0);

interface Pos {
  top: number;
  /** drawn over the anchor: there's more room above it than below, and it doesn't fit below */
  above: boolean;
  /** Only when it fits neither way: this tall, and it scrolls. */
  maxHeight: number | undefined;
  left: number | undefined;
  right: number | undefined;
  /** x of the anchor's centre, from the popover's right (or left) edge: where the arrow points */
  arrow: number;
  /** which edge the arrow is measured from (an end-aligned panel too wide for its anchor flips to start) */
  side: "start" | "end";
}

const GAP = 8;

/** Where the panel goes up and down: under the anchor when it fits, over it when there's more room there, never off the screen. */
export function placeVertically(anchor: { top: number; bottom: number }, height: number, view: { top: number; bottom: number }): Pick<Pos, "top" | "above" | "maxHeight"> {
  const below = view.bottom - GAP - (anchor.bottom + GAP);
  const over = anchor.top - GAP - (view.top + GAP);
  const above = height > below && over > below;
  const room = Math.max(120, above ? over : below);
  const h = Math.min(height, room);
  return { top: above ? Math.max(view.top + GAP, anchor.top - GAP - h) : Math.min(anchor.bottom + GAP, Math.max(view.top + GAP, view.bottom - GAP - h)), above, maxHeight: height > room ? room : undefined };
}

/** The part of the screen a panel can use: what the keyboard leaves, less the bars at the top and bottom. */
function usableHeight(): { top: number; bottom: number } {
  const vv = window.visualViewport;
  const s = getComputedStyle(document.documentElement);
  const inset = (name: string): number => parseFloat(s.getPropertyValue(name)) || 0;
  const top = vv?.offsetTop ?? 0;
  return { top: top + inset("--safe-t"), bottom: top + (vv?.height ?? window.innerHeight) - inset("--safe-b") };
}

/**
 * A floating panel under `anchor` (over it when there's no room below), drawn in a portal so pane
 * overflow can't clip it. Fixed position, re-placed on resize; closes on outside press and Escape
 * (focus returns to the anchor).
 */
export function Popover(props: {
  anchor: RefObject<HTMLElement | null>;
  open: boolean;
  onClose: () => void;
  /** which anchor edge the panel lines up with */
  align?: "start" | "end";
  className?: string;
  role?: "dialog" | "menu";
  label: string;
  arrow?: boolean;
  children: ReactNode;
}) {
  const { anchor, open, onClose, align = "end" } = props;
  const box = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<Pos | undefined>(undefined);

  useLayoutEffect(() => {
    if (!open) {
      setPos(undefined);
      return;
    }
    const place = () => {
      const r = anchor.current?.getBoundingClientRect();
      if (!r) return;
      // the screen less a strip iOS keeps for its status bar (iPhone Duo)
      const strip = sideInsets().right;
      const vw = window.innerWidth - strip;
      const mid = r.left + r.width / 2;
      // the panel's width once it has rendered: keep it on screen
      const w = box.current?.offsetWidth ?? 0;
      const up = placeVertically(r, naturalHeight(box.current), usableHeight());
      if (vw < 560) {
        // phone: full width with an 8 px gutter
        setPos({ ...up, left: 8, right: strip + 8, arrow: vw - 8 - mid, side: "end" });
      } else if (align === "end") {
        const right = Math.max(8, vw - r.right);
        if (w > 0 && vw - right - w < 8) setPos({ ...up, left: 8, right: undefined, arrow: mid - 8, side: "start" });
        else setPos({ ...up, left: undefined, right: strip + right, arrow: vw - right - mid, side: "end" });
      } else {
        const left = Math.min(Math.max(8, r.left), w > 0 ? Math.max(8, vw - 8 - w) : Infinity);
        setPos({ ...up, left, right: undefined, arrow: mid - left, side: "start" });
      }
    };
    // Follow the anchor: a banner appearing above it shifts the layout without a resize.
    let last = "";
    let raf = 0;
    const follow = () => {
      const r = anchor.current?.getBoundingClientRect();
      const key = r ? `${r.left},${r.right},${r.bottom},${window.innerWidth},${window.visualViewport?.height ?? window.innerHeight},${box.current?.offsetWidth ?? 0},${naturalHeight(box.current)}` : "";
      if (key !== last) {
        last = key;
        place();
      }
      raf = requestAnimationFrame(follow);
    };
    follow();
    return () => cancelAnimationFrame(raf);
  }, [open, anchor, align]);

  useDismiss(open, [box, anchor], () => {
    onClose();
    anchor.current?.focus();
  });

  if (!open || !pos) return null;
  const style = { top: pos.top, left: pos.left, right: pos.right, maxHeight: pos.maxHeight, ["--arrow" as string]: `${Math.round(pos.arrow)}px` };
  return createPortal(
    <div
      ref={box}
      className={`popover ${props.arrow ? `has-arrow arrow-${pos.side}` : ""} ${pos.above ? "above" : ""} ${pos.maxHeight !== undefined ? "scrolls" : ""} ${pos.left !== undefined && pos.right !== undefined ? "full" : ""} ${props.className ?? ""}`}
      style={style} role={props.role ?? "dialog"} aria-label={props.label}>
      {props.children}
    </div>,
    document.body,
  );
}
