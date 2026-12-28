import { useSyncExternalStore } from "react";
import { closeSettings, revealPane, selectStep } from "./ui.ts";

/**
 * The iOS app (apps/ios) is this page in a web view. It sets `window.spindlemateApp` before the page
 * loads, listens for `toNative` messages, and sends events back. In a browser all of this does nothing.
 */
export interface NativeApp {
  version: string;
  /** This phone's id in Settings → Notifications ("" until it has registered). */
  deviceId?: string;
  notifications?: "ask" | "allowed" | "denied";
  server?: string;
}

interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** What of the screen to keep clear of (page pixels). */
export interface NativeScreen {
  /** where it bends, while the phone is partly folded */
  fold?: Rect;
  /** the camera, and the clock and signal (on an iPhone Duo they sit at the top of a strip down the right side) */
  covered: Rect[];
}

type ToNative =
  | { type: "ready" }
  | { type: "login" }
  | { type: "signedOut" }
  | { type: "theme"; dark: boolean | null }
  | { type: "haptic" }
  | { type: "allowNotifications" }
  | { type: "changeServer" };

declare global {
  interface Window {
    spindlemateApp?: NativeApp;
    spindlemateScreen?: NativeScreen;
    webkit?: { messageHandlers?: { spindlemate?: { postMessage(m: ToNative): void } } };
  }
}

export function toNative(m: ToNative): void {
  window.webkit?.messageHandlers?.spindlemate?.postMessage(m);
}

export const inApp = (): boolean => window.spindlemateApp !== undefined;

function useWindowValue<T>(event: string, get: () => T): T {
  return useSyncExternalStore((fn) => {
    window.addEventListener(event, fn);
    return () => window.removeEventListener(event, fn);
  }, get);
}

export const useNativeApp = (): NativeApp | undefined => useWindowValue("spindlemate:app", () => window.spindlemateApp);
export const useNativeScreen = (): NativeScreen | undefined => useWindowValue("spindlemate:screen", () => window.spindlemateScreen);

/** A tapped notification: show what it was about. The Now bar already has whatever is waiting. */
window.addEventListener("spindlemate:open", (e) => {
  const { kind, planId } = (e as CustomEvent<{ kind?: string; planId?: string }>).detail;
  closeSettings();
  if (planId !== undefined) {
    revealPane("copilot");
    selectStep({ planId, step: 0 });
  } else revealPane(kind === "copilot" ? "copilot" : "instrument");
});
