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

export function App() {
  return (
    <div className="app">
      <ConnectionBar />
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
          <PreviewHost />
          <FilesPanel />
          <Console />
          <DiagnosePanel />
        </div>
      </main>
    </div>
  );
}
