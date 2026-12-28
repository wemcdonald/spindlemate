import type { ReactNode } from "react";
import type { PublicSettings } from "@spindlemate/protocol";
import { useStore } from "../../store.ts";
import { useCuttingTools } from "../../cuttingTools.ts";
import { CuttingToolsSection } from "../tools/CuttingToolsSection.tsx";
import { closeSettings, openSettings, useUi, type SettingsSection } from "../../ui.ts";
import { Icon } from "../shell/icons.tsx";
import { CopilotSettings, copilotStatus } from "./CopilotSettings.tsx";
import { NotificationsSection } from "./NotificationsSection.tsx";
import { AccountSection, CameraSection, FeaturesSection, MachineSection, McpSection, RotarySection, SafetySection } from "./sections.tsx";

/**
 * Settings, its own page (gear in the top bar). The top bar stays above it, so STOP and the machine
 * state are always on screen; the panes stay mounted underneath, so nothing unsaved is lost.
 * Desktop: the list of sections on the left, one section on the right. Phone: the list, then a section.
 */

interface SectionDef {
  id: SettingsSection;
  label: string;
  blurb: string;
  icon: () => ReactNode;
}

export const SETTINGS_SECTIONS: readonly SectionDef[] = [
  { id: "copilot", label: "Copilot", blurb: "The assistant that reads the machine, edits Parts and proposes plans: who runs it, which model, and what it may do without asking. Nothing moves until you approve a plan.", icon: Icon.sparkle },
  { id: "machine", label: "Machine", blurb: "The connection to the Z1, and its diagnose report.", icon: Icon.screen },
  { id: "tools", label: "Cutting tools", blurb: "The end mills, drills, bits and laser you own, and how many. The copilot plans with these, and files that need a tool you don't have get a warning before they run.", icon: Icon.bolt },
  { id: "safety", label: "Safety", blurb: "The limits every move is checked against, the kinds of step that always ask, and commands that are never sent.", icon: Icon.shield },
  { id: "rotary", label: "4th axis", blurb: "Where the rotary module sits, and its sizes for the bed drawing.", icon: Icon.rotate },
  { id: "camera", label: "Camera", blurb: "The Z1's camera.", icon: Icon.camera },
  { id: "features", label: "Features", blurb: "Optional helpers you can turn on or off.", icon: Icon.toggle },
  { id: "notifications", label: "Notifications", blurb: "What the iOS app tells your phone about, and which phones.", icon: Icon.bell },
  { id: "access", label: "Access", blurb: "Who can control the machine: the password, and tokens for MCP clients.", icon: Icon.key },
];

type Status = { text: string; warn: boolean } | undefined;

function useStatuses(): Partial<Record<SettingsSection, Status>> {
  const settings = useStore((s) => s.settings);
  const connection = useStore((s) => s.connection);
  const toolsOut = useCuttingTools((s) => s.tools?.filter((t) => t.count === 0).length ?? 0);
  return {
    copilot: copilotStatus(settings),
    machine: { text: connection === "connected" ? "connected" : connection, warn: connection !== "connected" && connection !== "stale" },
    features: settings ? { text: settings.features.suggestions ? "suggestions on" : "suggestions off", warn: false } : undefined,
    tools: toolsOut > 0 ? { text: `${toolsOut} out`, warn: true } : undefined,
    access: settings && !settings.auth.hasPassword ? { text: "no password", warn: true } : undefined,
  };
}

function SectionBody({ id, settings }: { id: SettingsSection; settings: PublicSettings }) {
  // `key` remounts a section's draft when the saved value changes elsewhere.
  switch (id) {
    case "copilot":
      return <CopilotSettings settings={settings} />;
    case "machine":
      return <MachineSection />;
    case "tools":
      return <CuttingToolsSection />;
    case "safety":
      return (
        <>
          <SafetySection key={JSON.stringify(settings.safety)} safety={settings.safety} />
          <p className="dim small">How plans are approved, and what the copilot may do with a Part's code, are under Copilot → Safety.</p>
        </>
      );
    case "rotary":
      return <RotarySection />;
    case "camera":
      return <CameraSection />;
    case "features":
      return <FeaturesSection settings={settings} />;
    case "notifications":
      return <NotificationsSection />;
    case "access":
      return (
        <>
          <AccountSection hasPassword={settings.auth.hasPassword} />
          <McpSection tokens={settings.mcpTokens} />
        </>
      );
  }
}

function Section({ def }: { def: SectionDef }) {
  const settings = useStore((s) => s.settings);
  const one = def.id !== "access" && def.id !== "safety";
  return (
    <div className={`set-sec ${one ? "solo" : ""}`} aria-labelledby={`set-h-${def.id}`}>
      <h1 id={`set-h-${def.id}`}>{def.label}</h1>
      <p className="set-blurb">{def.blurb}</p>
      {settings ? <SectionBody id={def.id} settings={settings} /> : <p className="dim">Loading settings…</p>}
    </div>
  );
}

function Nav({ active, statuses }: { active: SettingsSection | undefined; statuses: Partial<Record<SettingsSection, Status>> }) {
  return (
    <nav className="set-nav" aria-label="Settings sections">
      {SETTINGS_SECTIONS.map((d) => {
        const st = statuses[d.id];
        return (
          <button key={d.id} className={`set-nav-i ${active === d.id ? "on" : ""}`} aria-current={active === d.id ? "page" : undefined} onClick={() => openSettings(d.id)}>
            <d.icon />
            <span className="set-nav-l">{d.label}</span>
            {st && <span className={`set-nav-st ${st.warn ? "warn" : ""}`}>{st.text}</span>}
          </button>
        );
      })}
    </nav>
  );
}

export function SettingsPage({ phone }: { phone: boolean }) {
  const section = useUi((s) => s.settingsSection);
  const statuses = useStatuses();
  if (phone) {
    const def = SETTINGS_SECTIONS.find((d) => d.id === section);
    return (
      <main className="set-page phone" aria-label="Settings">
        {def ? (
          <>
            <button className="set-back" onClick={() => openSettings(undefined)}>
              <Icon.back /> Settings
            </button>
            <Section def={def} />
          </>
        ) : (
          <>
            <button className="set-back" onClick={closeSettings}>
              <Icon.back /> Back to the machine
            </button>
            <h1 className="set-title">Settings</h1>
            <Nav active={undefined} statuses={statuses} />
          </>
        )}
      </main>
    );
  }
  const def = SETTINGS_SECTIONS.find((d) => d.id === section) ?? SETTINGS_SECTIONS[0]!;
  return (
    <main className="set-page" aria-label="Settings">
      <div className="set-side">
        <button className="set-back" onClick={closeSettings}>
          <Icon.back /> Back to the machine
        </button>
        <h2 className="set-title">Settings</h2>
        <Nav active={def.id} statuses={statuses} />
      </div>
      <div className="set-main">
        <Section key={def.id} def={def} />
      </div>
    </main>
  );
}
