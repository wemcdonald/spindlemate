import { useEffect } from "react";
import { LoginScreen } from "./components/Login.tsx";
import { PasswordBanner } from "./components/PasswordBanner.tsx";
import { NowBar } from "./components/shell/NowBar.tsx";
import { ConceptHost } from "./components/shell/Overlays.tsx";
import { AddToolHost } from "./components/tools/AddToolDialog.tsx";
import { Palette } from "./components/shell/Palette.tsx";
import { PhoneMain, PhoneNav } from "./components/shell/Phone.tsx";
import { TopBar } from "./components/shell/TopBar.tsx";
import { useHideOnScroll, useKeyboardInset, useViewport } from "./components/shell/useViewport.ts";
import { Workspace } from "./components/shell/Workspace.tsx";
import { SettingsPage } from "./components/settings/SettingsPage.tsx";
import { Toasts } from "./components/Toasts.tsx";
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
  const { mode, landscape } = useViewport();
  const phone = mode === "phone";
  const keyboard = useKeyboardInset(phone);
  const scrolled = useHideOnScroll(phone && !landscape);
  if (!session) return <div className="login dim">Connecting…</div>;
  if (session.authRequired && !session.loggedIn) return <LoginScreen />;
  const cls = ["app", phone && "is-phone", phone && landscape && "is-landscape", phone && (keyboard || scrolled) && "tabs-hidden", keyboard && "kb-open"].filter(Boolean).join(" ");
  return (
    <div className={cls}>
      {/* phone: the Now bar line is the top bar (machine state, what's waiting, STOP, a menu) */}
      {!phone && <TopBar />}
      <PasswordBanner />
      <NowBar phone={phone} landscape={landscape} />
      {settingsOpen && <SettingsPage phone={phone} />}
      {/* kept mounted under Settings so unsaved edits and the copilot's draft survive */}
      <div className="app-body" hidden={settingsOpen}>
        {phone ? <PhoneMain /> : <Workspace mode={mode} />}
      </div>
      {phone && <PhoneNav landscape={landscape} />}
      <ConceptHost />
      <AddToolHost />
      <Toasts />
      <Palette />
    </div>
  );
}
