import { AlarmBanner } from "./components/AlarmBanner.tsx";
import { ConnectionBar } from "./components/ConnectionBar.tsx";
import { Console } from "./components/Console.tsx";
import { DiagnosePanel } from "./components/DiagnosePanel.tsx";
import { Dro } from "./components/Dro.tsx";
import { FilesPanel } from "./components/FilesPanel.tsx";
import { JogPad } from "./components/JogPad.tsx";
import { MachineButtons } from "./components/MachineButtons.tsx";
import { JobPanel } from "./components/JobPanel.tsx";
import { Overrides } from "./components/Overrides.tsx";
import { PreviewHost } from "./components/PreviewHost.tsx";
import { Toasts } from "./components/Toasts.tsx";
import { CameraPanel } from "./components/CameraPanel.tsx";
import { EventLogPanel } from "./components/EventLogPanel.tsx";
import { LoginScreen } from "./components/Login.tsx";
import { PasswordBanner } from "./components/PasswordBanner.tsx";
import { CopilotPanel } from "./components/CopilotPanel.tsx";
import { PlansPanel } from "./components/PlansPanel.tsx";
import { ProbingPanel } from "./components/ProbingPanel.tsx";
import { SettingsPanel } from "./components/SettingsPanel.tsx";
import { useStore } from "./store.ts";

export function App() {
  const session = useStore((s) => s.session);
  if (!session) return <div className="login dim">Connecting...</div>;
  if (session.authRequired && !session.loggedIn) return <LoginScreen />;
  return (
    <div className="app">
      <ConnectionBar />
      <PasswordBanner />
      <AlarmBanner />
      <Toasts />
      <main className="cols">
        <div className="col">
          <Dro />
          <MachineButtons />
          <JobPanel />
          <Overrides />
          <JogPad />
        </div>
        <div className="col wide">
          <PlansPanel />
          <CopilotPanel />
          <PreviewHost />
          <CameraPanel />
          <ProbingPanel />
          <FilesPanel />
          <Console />
          <DiagnosePanel />
          <EventLogPanel />
          <SettingsPanel />
        </div>
      </main>
    </div>
  );
}
