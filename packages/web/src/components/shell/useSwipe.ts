import { useEffect, type RefObject } from "react";

/** Things with a sideways drag, or a hold, of their own. A canvas (a 3D view) gives up its edges. */
const OWN_DRAG = ".jogpad, .sheet-host, input, textarea, select, [contenteditable], [role=slider], [role=separator]";
/** How far a swipe goes before it counts, as a part of the width. */
const FAR = 0.22;
/** A swipe that starts this close to the side of the page (px) is ours, even on a 3D view. */
const EDGE = 32;

function scrollsSideways(from: Element, root: Element): boolean {
  for (let el: Element | null = from; el && el !== root; el = el.parentElement) {
    if (el.scrollWidth > el.clientWidth + 1 && /(auto|scroll)/.test(getComputedStyle(el).overflowX)) return true;
  }
  return false;
}

/**
 * Swipe left or right on a page to go to the next one. The page follows the finger; `go` gets 1 or
 * -1 and returns false when there's nothing that way. A 3D view turns with a drag, so there a swipe
 * has to start at the side of the page.
 */
export function useSwipe(ref: RefObject<HTMLElement>, go: (dir: 1 | -1) => boolean): void {
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    let at: { x: number; y: number; t: number; dir: "undecided" | "across" | "no" } | undefined;
    const put = (dx: number, ms: number) => {
      el.style.transition = ms ? `transform ${ms}ms ease-out` : "none";
      el.style.transform = dx ? `translateX(${dx}px)` : "";
    };
    const atEdge = (x: number) => {
      const r = el.getBoundingClientRect();
      return x < r.left + EDGE || x > r.right - EDGE;
    };
    // keep a swipe from the edge from turning the 3D view as well
    const down = (e: PointerEvent) => {
      if (e.pointerType === "touch" && e.isPrimary && e.target instanceof HTMLCanvasElement && atEdge(e.clientX)) e.stopPropagation();
    };
    const start = (e: TouchEvent) => {
      const t = e.touches[0];
      const target = e.target;
      if (e.touches.length !== 1 || !t || !(target instanceof Element) || target.closest(OWN_DRAG) || (target instanceof HTMLCanvasElement && !atEdge(t.clientX)) || scrollsSideways(target, el)) {
        if (at?.dir === "across") put(0, 150);
        at = undefined;
        return;
      }
      at = { x: t.clientX, y: t.clientY, t: e.timeStamp, dir: "undecided" };
    };
    const move = (e: TouchEvent) => {
      const t = e.touches[0];
      if (!at || !t || at.dir === "no") return;
      const dx = t.clientX - at.x;
      const dy = t.clientY - at.y;
      if (at.dir === "undecided") {
        if (Math.hypot(dx, dy) < 10) return;
        at.dir = Math.abs(dx) > 1.5 * Math.abs(dy) ? "across" : "no";
        if (at.dir === "no") return;
      }
      e.preventDefault(); // it's ours now: no scrolling, and no click at the end
      put(dx * 0.6, 0);
    };
    const end = (e: TouchEvent) => {
      const s = at;
      at = undefined;
      if (s?.dir !== "across") return;
      const dx = (e.changedTouches[0]?.clientX ?? s.x) - s.x;
      const flick = Math.abs(dx) > 40 && Math.abs(dx) / Math.max(1, e.timeStamp - s.t) > 0.5;
      const dir = dx < 0 ? 1 : -1;
      if (e.type === "touchend" && (flick || Math.abs(dx) > el.clientWidth * FAR) && go(dir)) {
        // the new page comes in from the side it was on
        put(dir * 48, 0);
        void el.offsetWidth;
        put(0, 180);
      } else put(0, 150);
    };
    el.addEventListener("pointerdown", down, true);
    el.addEventListener("touchstart", start, { passive: true });
    el.addEventListener("touchmove", move, { passive: false });
    el.addEventListener("touchend", end);
    el.addEventListener("touchcancel", end);
    return () => {
      el.removeEventListener("pointerdown", down, true);
      el.removeEventListener("touchstart", start);
      el.removeEventListener("touchmove", move);
      el.removeEventListener("touchend", end);
      el.removeEventListener("touchcancel", end);
    };
  }, [ref, go]);
}
