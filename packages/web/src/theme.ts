import { useEffect, useState } from "react";
import { toNative } from "./nativeApp.ts";
import { useUi } from "./ui.ts";

export type ResolvedTheme = "light" | "dark";

function systemTheme(): ResolvedTheme {
  try {
    return window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
  } catch {
    return "dark";
  }
}

/** Resolved theme (system preference unless the toggle chose one); also applies it to <html>. */
export function useResolvedTheme(): ResolvedTheme {
  const choice = useUi((s) => s.theme);
  const [sys, setSys] = useState<ResolvedTheme>(systemTheme);
  useEffect(() => {
    let mq: MediaQueryList | undefined;
    try {
      mq = window.matchMedia("(prefers-color-scheme: light)");
    } catch {
      return;
    }
    const f = () => setSys(mq?.matches ? "light" : "dark");
    mq.addEventListener("change", f);
    return () => mq?.removeEventListener("change", f);
  }, []);
  return choice === "system" ? sys : choice;
}

/** Mount once (App): keeps `data-theme` on <html> in sync. */
export function useApplyTheme(): ResolvedTheme {
  const t = useResolvedTheme();
  const choice = useUi((s) => s.theme);
  useEffect(() => {
    document.documentElement.dataset["theme"] = t;
  }, [t]);
  // null: the app follows the phone, and the page follows the app
  useEffect(() => toNative({ type: "theme", dark: choice === "system" ? null : choice === "dark" }), [choice]);
  return t;
}

/** Read a CSS custom property from <html> (e.g. for three.js materials). Call after the theme applied. */
export function cssVar(name: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}
