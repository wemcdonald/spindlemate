import { useStore } from "../store.ts";
import { send } from "../ws.ts";
import { Collapsible } from "./Collapsible.tsx";

export function DiagnosePanel() {
  const { diagnose, link } = useStore();
  return (
    <Collapsible
      title="Diagnose"
      actions={<button disabled={link !== "open"} onClick={() => send({ type: "diagnose" })}>Refresh</button>}
    >
      {diagnose ? (
        <>
          <div className="btnrow">
            <span className="chip">RSSI {diagnose.rssi ?? "---"} dBm</span>
            <span className={`chip ${diagnose.eStop ? "conn-disconnected" : ""}`}>
              E-stop {diagnose.eStop === undefined ? "?" : diagnose.eStop ? "PRESSED" : "ok"}
            </span>
          </div>
          <table className="kv">
            <tbody>
              {Object.entries(diagnose.fields).map(([k, v]) => (
                <tr key={k}><th>{k}</th><td>{v.join(", ")}</td></tr>
              ))}
            </tbody>
          </table>
        </>
      ) : (
        <div className="dim">No diagnose data yet. Press Refresh.</div>
      )}
    </Collapsible>
  );
}
