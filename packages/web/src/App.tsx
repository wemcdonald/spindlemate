import { useEffect, type CSSProperties } from "react";
import { LoginScreen } from "./components/Login.tsx";
import { PasswordBanner } from "./components/PasswordBanner.tsx";
import { NowBar } from "./components/shell/NowBar.tsx";
import { ConceptHost } from "./components/shell/Overlays.tsx";
import { AddToolHost } from "./components/tools/AddToolDialog.tsx";
import { Palette } from "./components/shell/Palette.tsx";
import { PhoneMain, PhoneNav } from "./components/shell/Phone.tsx";
import { TopBar } from "./components/shell/TopBar.tsx";
import { useKeyboardInset, useViewport } from "./components/shell/useViewport.ts";
import { Workspace } from "./components/shell/Workspace.tsx";
import { SettingsPage } from "./components/settings/SettingsPage.tsx";
import { Toasts } from "./components/Toasts.tsx";
import { toNative, useNativeScreen } from "./nativeApp.ts";
import { feedHold } from "./machine.ts";
import { useStore } from "./store.ts";
import { useApplyTheme } from "./theme.ts";
import { useUi } from "./ui.ts";

function isTyping(t: EventTarget | null): boolean {
  if (!(t instanceof HTMLElement)) return false;
  const tag = t.tagName;
  if (tag === "TEXTAREA" || tag === "SELECT") return true;
  if (tag === "INPUT") {
    const type = (t as HTMLInputElement).type;
    return !["button", "checkbox", "radio", "range", "submit", "reset"].includes(type);
  }
  return t.isContentEditable;
}

/** Esc = feed hold (not while typing; never a Stop binding). ⌘K / Ctrl+K = palette. */
function useGlobalKeys(): void {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        useUi.setState((s) => ({ paletteOpen: !s.paletteOpen }));
        return;
      }
      if (e.key === "Escape" && !e.defaultPrevented && !isTyping(e.target) && !useUi.getState().paletteOpen) {
        feedHold();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
}

export function App() {
  useApplyTheme();
  useGlobalKeys();
  const settingsOpen = useUi((s) => s.settingsOpen);
  const session = useStore((s) => s.session);
  const { mode, rail } = useViewport();
  const covered = useNativeScreen()?.covered.filter((r) => r.x > window.innerWidth / 2) ?? [];
  const phone = mode === "phone";
  const keyboard = useKeyboardInset(phone);
  const shown = !session ? undefined : session.authRequired && !session.loggedIn ? "login" : "ready";
  useEffect(() => {
    if (shown) toNative({ type: shown });
  }, [shown]);
  if (!session) return <div className="login dim">Connecting…</div>;
  if (session.authRequired && !session.loggedIn) return <LoginScreen />;
  const cls = ["app", phone && "is-phone", rail && `rail-${rail}`, phone && keyboard && "tabs-hidden", keyboard && "kb-open"].filter(Boolean).join(" ");
  // the strip's rail starts under the clock
  const style = rail === "right" ? ({ "--rail-top": `${covered.length ? Math.max(...covered.map((r) => r.y + r.height)) : 170}px` } as CSSProperties) : undefined;
  return (
    <div className={cls} style={style}>
      {/* phone: the Now bar line is the top bar (machine state, what's waiting, STOP, a menu) */}
      {!phone && <TopBar />}
      <PasswordBanner />
      <NowBar phone={phone} rail={rail !== undefined} />
      {settingsOpen && <SettingsPage phone={phone} />}
      {/* kept mounted under Settings so unsaved edits and the copilot's draft survive */}
      <div className="app-body" hidden={settingsOpen}>
        {phone ? <PhoneMain /> : <Workspace mode={mode} />}
      </div>
      {phone && <PhoneNav rail={rail !== undefined} />}
      <ConceptHost />
      <AddToolHost />
      <Toasts />
      <Palette />
    </div>
  );
}
