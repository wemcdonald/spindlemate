import { AlarmBanner } from "./components/AlarmBanner.tsx";
import { ConnectionBar } from "./components/ConnectionBar.tsx";
import { Console } from "./components/Console.tsx";
import { DiagnosePanel } from "./components/DiagnosePanel.tsx";
import { Dro } from "./components/Dro.tsx";
import { FilesPanel } from "./components/FilesPanel.tsx";
import { JogPad } from "./components/JogPad.tsx";
import { MachineButtons } from "./components/MachineButtons.tsx";

export function App() {
  return (
    <div className="app">
      <ConnectionBar />
      <AlarmBanner />
      <main className="cols">
        <div className="col">
          <Dro />
          <MachineButtons />
          <JogPad />
        </div>
        <div className="col">
          <Console />
          <DiagnosePanel />
          <FilesPanel />
        </div>
      </main>
    </div>
  );
}
