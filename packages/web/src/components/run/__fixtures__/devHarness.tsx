import { createRoot } from "react-dom/client";
import { useState } from "react";
import { PartPanel } from "../PartPanel.tsx";
import { PartPicker } from "../PartPicker.tsx";
import { ProcessBar } from "../ProcessBar.tsx";
import { RunPanel } from "../RunPanel.tsx";
import { SetupPanel } from "../SetupPanel.tsx";
import "./harness.css";

// Dev-only page (open /dev-run.html?fixture=run[&tab=run|part|setup][&req=align|measure|...][&theme=light]).
// The real shell is built elsewhere; this just hosts the Run/Part components with the design tokens.
const params = new URLSearchParams(location.search);
document.documentElement.dataset.theme = params.get("theme") ?? "dark";

function Harness() {
  const [tab, setTab] = useState(params.get("tab") ?? "run");
  return (
    <div className="hx">
      <header className="hx-top">
        <b>Makera_Z1_demo</b>
        <PartPicker />
        <div style={{ flex: 1 }} />
        <button className="hx-stop">STOP</button>
      </header>
      <ProcessBar />
      <nav className="hx-tabs">
        {["run", "part", "setup"].map((t) => (
          <button key={t} className={t === tab ? "on" : ""} onClick={() => setTab(t)}>
            {t}
          </button>
        ))}
      </nav>
      <main className="hx-main">{tab === "run" ? <RunPanel /> : tab === "part" ? <PartPanel /> : <SetupPanel />}</main>
    </div>
  );
}

const root = document.getElementById("root");
if (root) createRoot(root).render(<Harness />);
