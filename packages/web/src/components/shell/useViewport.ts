import { useEffect, useState } from "react";

export type ViewportMode = "phone" | "tablet" | "desktop";
export const PHONE_MAX = 820;
export const TABLET_MAX = 1200;
/** Below this height the panes have no room: a phone on its side gets the phone layout too. */
export const SHORT_MAX = 520;

interface Viewport {
  mode: ViewportMode;
  width: number;
  /** Phone layout on a screen wider than tall: the tabs become a rail down the left side. */
  landscape: boolean;
}

function measure(): Viewport {
  const width = window.innerWidth;
  const height = window.innerHeight;
  const short = height < SHORT_MAX && width < TABLET_MAX;
  const mode: ViewportMode = width < PHONE_MAX || short ? "phone" : width < TABLET_MAX ? "tablet" : "desktop";
  return { width, mode, landscape: mode === "phone" && width > height };
}

export function useViewport(): Viewport {
  const [v, setV] = useState(measure);
  useEffect(() => {
    const f = () =>
      setV((prev) => {
        const next = measure();
        return next.mode === prev.mode && next.width === prev.width && next.landscape === prev.landscape ? prev : next;
      });
    window.addEventListener("resize", f);
    return () => window.removeEventListener("resize", f);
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

/**
 * Phone: true after scrolling down a page, false again on scrolling up or reaching the top. The
 * tabs slide away while it's true, like a browser's address bar.
 */
export function useHideOnScroll(on: boolean): boolean {
  const [hidden, setHidden] = useState(false);
  useEffect(() => {
    if (!on) {
      setHidden(false);
      return;
    }
    const last = new WeakMap<EventTarget, number>();
    const f = (e: Event) => {
      const el = e.target;
      if (!(el instanceof HTMLElement) || !el.closest(".app-body, .set-page")) return;
      const top = el.scrollTop;
      const prev = last.get(el) ?? 0; // pages start at the top
      last.set(el, top);
      const room = el.scrollHeight - el.clientHeight;
      if (top < 24 || room < 120) setHidden(false);
      else if (top - prev > 6) setHidden(true);
      else if (prev - top > 6 && top < room - 4) setHidden(false); // iOS bounces back at the bottom
    };
    document.addEventListener("scroll", f, { capture: true, passive: true });
    return () => document.removeEventListener("scroll", f, { capture: true });
  }, [on]);
  return hidden;
}
