import { useStore } from "../store.ts";
import { fmt3, hms } from "../util.ts";

export function Dro() {
  const { status, connection, link } = useStore();
  const stale = connection === "stale" || link !== "open" || connection === "disconnected" || connection === "released";
  const st = status?.state;
  const stateCls = st ? `state-${st.split(":")[0]?.toLowerCase() ?? ""}` : "";
  const rows: Array<["X" | "Y" | "Z" | "A", "x" | "y" | "z" | "a"]> = [["X", "x"], ["Y", "y"], ["Z", "z"], ["A", "a"]];
  return (
    <section className={`panel dro ${stale ? "stale" : ""}`}>
      <header className="panel-head">
        <span className={`chip state ${stateCls}`}>{st ?? "---"}</span>
        {stale && <span className="chip conn-stale">{connection === "stale" ? "STALE" : "NO DATA"}</span>}
      </header>
      <div className="panel-body">
        <table className="dro-table">
          <thead>
            <tr><th /><th>Work</th><th>Machine</th></tr>
          </thead>
          <tbody>
            {rows.map(([label, k]) => (
              <tr key={k}>
                <th>{label}</th>
                <td>{fmt3(status?.wpos[k])}</td>
                <td className="mach">{fmt3(status?.mpos[k])}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <div className="stats">
          <div>
            <span className="dim">Feed</span>{" "}
            {status?.feed ? `${status.feed.current.toFixed(0)} / ${status.feed.target.toFixed(0)} mm/min (${status.feed.overridePct}%)` : "---"}
          </div>
          <div>
            <span className="dim">Spindle</span>{" "}
            {status?.spindle ? `${status.spindle.current.toFixed(0)} / ${status.spindle.target.toFixed(0)} rpm (${status.spindle.overridePct}%)` : "---"}
          </div>
          <div>
            <span className="dim">Tool</span>{" "}
            {status?.tool ? `T${status.tool.number}  TLO ${fmt3(status.tool.tlo)}` : "---"}
          </div>
        </div>
        {status?.progress && (
          <div className="progress">
            <div className="bar"><div style={{ width: `${Math.min(100, Math.max(0, status.progress.percent))}%` }} /></div>
            <div className="dim">
              {status.progress.lines} lines &middot; {status.progress.percent.toFixed(0)}% &middot; {hms(status.progress.elapsedSec)}
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
