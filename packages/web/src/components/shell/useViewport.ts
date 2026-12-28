import { useEffect, useState } from "react";

export type ViewportMode = "phone" | "tablet" | "desktop";
export const PHONE_MAX = 820;
export const TABLET_MAX = 1200;
/** Below this height the panes have no room: a phone on its side gets the phone layout too. */
export const SHORT_MAX = 520;

interface Viewport {
  mode: ViewportMode;
  width: number;
  /**
   * Phone layout: the side the sections go down as a rail, with the machine's state and STOP.
   * "right" when the phone keeps a strip clear there for its status bar (iPhone Duo): the rail costs
   * no room in it. "left" on its side. Undefined: a grip along the bottom.
   */
  rail: "left" | "right" | undefined;
}

/** A safe area at least this wide is a strip a rail fits in. */
const STRIP_MIN = 60;

/** The width iOS keeps clear on each side. */
export function sideInsets(): { left: number; right: number } {
  const s = getComputedStyle(document.documentElement);
  return { left: parseFloat(s.getPropertyValue("--safe-l")) || 0, right: parseFloat(s.getPropertyValue("--safe-r")) || 0 };
}

function measure(): Viewport {
  const width = window.innerWidth;
  const height = window.innerHeight;
  const short = height < SHORT_MAX && width < TABLET_MAX;
  const mode: ViewportMode = width < PHONE_MAX || short ? "phone" : width < TABLET_MAX ? "tablet" : "desktop";
  const inset = sideInsets();
  // a plain iPhone on its side keeps both sides clear; only one side is a strip
  const strip = inset.right >= STRIP_MIN && inset.right > inset.left + 20;
  return { width, mode, rail: mode !== "phone" ? undefined : strip ? "right" : width > height ? "left" : undefined };
}

export function useViewport(): Viewport {
  const [v, setV] = useState(measure);
  useEffect(() => {
    const f = () =>
      setV((prev) => {
        const next = measure();
        return next.mode === prev.mode && next.width === prev.width && next.rail === prev.rail ? prev : next;
      });
    f();
    window.addEventListener("resize", f);
    // the insets can change after the size has
    window.addEventListener("spindlemate:screen", f);
    return () => {
      window.removeEventListener("resize", f);
      window.removeEventListener("spindlemate:screen", f);
    };
  }, []);
  return v;
}

function isTextField(el: Element | null): boolean {
  if (el instanceof HTMLTextAreaElement) return true;
  if (el instanceof HTMLInputElement) return !["button", "checkbox", "radio", "range", "submit", "reset", "file", "color"].includes(el.type);
  return el instanceof HTMLElement && el.isContentEditable;
}

/**
 * Phone: the part of the screen the on-screen keyboard leaves, as --vv-h and --vv-top, so the app
 * (and the copilot's message box at its foot) stays above the keyboard. iOS Safari doesn't shrink
 * the page for the keyboard; it only shrinks the visual viewport. Returns whether a keyboard is up.
 */
export function useKeyboardInset(on: boolean): boolean {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const vv = window.visualViewport;
    const root = document.documentElement;
    if (!on || !vv) return;
    const touch = window.matchMedia?.("(pointer: coarse)").matches ?? false;
    const f = () => {
      root.style.setProperty("--vv-h", `${vv.height}px`);
      root.style.setProperty("--vv-top", `${vv.offsetTop}px`);
      // iOS: a big bite out of the layout height is the keyboard, not a browser bar. Android
      // (interactive-widget=resizes-content) shrinks the whole page instead: there, typing into a
      // text field on a touch screen means the keyboard is up.
      setOpen(window.innerHeight - vv.height > 140 || (touch && isTextField(document.activeElement)));
    };
    f();
    vv.addEventListener("resize", f);
    vv.addEventListener("scroll", f);
    document.addEventListener("focusin", f);
    document.addEventListener("focusout", f);
    return () => {
      vv.removeEventListener("resize", f);
      vv.removeEventListener("scroll", f);
      document.removeEventListener("focusin", f);
      document.removeEventListener("focusout", f);
      root.style.removeProperty("--vv-h");
      root.style.removeProperty("--vv-top");
      setOpen(false);
    };
  }, [on]);
  return open;
}
