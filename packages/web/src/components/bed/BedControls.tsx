import { useStore } from "../../store.ts";
import { useUi, type BedView, type LayerId } from "../../ui.ts";
import { useBedSetup, useResolvedRotary, useToolpath } from "../../bed/useBedScene.ts";

const VIEWS: { id: BedView; label: string; tip: string }[] = [
  { id: "top", label: "Top", tip: "Top-down view of the bed (X/Y plan)" },
  { id: "front", label: "Front", tip: "Front view of the bed (X/Z side profile)" },
  { id: "3d", label: "3D", tip: "Orbitable 3D view of the bed" },
];

const LAYERS: { id: LayerId; label: string; swatch: string; tip: string }[] = [
  { id: "plan", label: "Plan", swatch: "var(--path)", tip: "Show or hide the path of the copilot plan being proposed or run" },
  { id: "toolpath", label: "Toolpath", swatch: "var(--feedpath)", tip: "Show or hide the loaded G-code toolpath" },
  { id: "stock", label: "Stock", swatch: "var(--stock)", tip: "Show or hide the stock (raw material) outline" },
  { id: "model", label: "Part", swatch: "var(--model)", tip: "Show or hide the part's 3D model" },
  { id: "origins", label: "Origins", swatch: "var(--ok)", tip: "Show or hide work coordinate origins (G54-G59)" },
  { id: "probe", label: "Probe hits", swatch: "var(--warn)", tip: "Show or hide points where the probe touched" },
  { id: "limits", label: "Limits", swatch: "var(--bad)", tip: "Show the travel envelope and highlight moves that go outside it" },
];

/**
 * "4th axis" chip: shows whether the rotary is drawn. Click forces it the other way (remembered in
 * this browser); the × next to a forced chip goes back to automatic (setup, toolpath A moves).
 */
function RotaryChip() {
  const manual = useUi((s) => s.rotaryManual);
  const previewId = useStore((s) => s.previewId);
  const load = useToolpath(previewId);
  const setup = useBedSetup();
  const r = useResolvedRotary(setup, load?.state === "ready" && load.data?.angles !== undefined);
  const auto = manual === undefined;
  const title = `4th axis ${r.on ? "shown" : "hidden"}: ${r.reason}${auto ? " (automatic). Click to force it " + (r.on ? "off" : "on") + "." : ". Click to force it " + (r.on ? "off" : "on") + "; × goes back to automatic."}`;
  return (
    <span className="chip-group">
      <button className={`chip ${r.on ? "on" : ""}`} aria-pressed={r.on} title={title} onClick={() => useUi.setState({ rotaryManual: !r.on })}>
        <i className="sw" style={{ background: "var(--rotary-2)" }} />
        4th axis{auto ? "" : " (set)"}
      </button>
      {!auto && (
        <button className="chip chip-x" aria-label="4th axis: back to automatic" title="Back to automatic" onClick={() => useUi.setState({ rotaryManual: undefined })}>
          ×
        </button>
      )}
    </span>
  );
}

/** Bed pane header contents: view switch, layer chips, loaded file. */
export function BedControls() {
  const view = useUi((s) => s.bedView);
  const layers = useUi((s) => s.layers);
  const previewId = useStore((s) => s.previewId);
  const file = useStore((s) => s.library.find((f) => f.id === previewId));
  return (
    <div className="bed-controls">
      <div className="seg bed-views" role="group" aria-label="Bed view" title="Camera angle for the bed">
        {VIEWS.map((v) => (
          <button key={v.id} className={view === v.id ? "on" : ""} aria-pressed={view === v.id} title={v.tip} onClick={() => useUi.setState({ bedView: v.id })}>
            {v.label}
          </button>
        ))}
      </div>
      <div className="bed-chips" role="group" aria-label="Bed layers">
        <RotaryChip />
        {LAYERS.map((l) => (
          <button
            key={l.id}
            className={`chip ${layers[l.id] ? "on" : ""}`}
            aria-pressed={layers[l.id]}
            title={l.tip}
            onClick={() => useUi.setState((s) => ({ layers: { ...s.layers, [l.id]: !s.layers[l.id] } }))}
          >
            <i className="sw" style={{ background: l.swatch }} />
            {l.label}
          </button>
        ))}
      </div>
      {file && (
        <span className="bed-file" title={file.name}>
          <span className="bed-file-name">{file.name}</span>
          <button className="link" aria-label="Close toolpath" title="Remove the toolpath from the bed" onClick={() => useStore.setState({ previewId: undefined })}>
            ✕
          </button>
        </span>
      )}
    </div>
  );
}
