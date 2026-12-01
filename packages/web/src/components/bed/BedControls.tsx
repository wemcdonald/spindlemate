import { useStore } from "../../store.ts";
import { useUi, type BedView, type LayerId } from "../../ui.ts";
import { useBedSetup, useResolvedRotary, useToolpath } from "../../bed/useBedScene.ts";

const VIEWS: { id: BedView; label: string }[] = [
  { id: "top", label: "Top" },
  { id: "front", label: "Front" },
  { id: "3d", label: "3D" },
];

const LAYERS: { id: LayerId; label: string; swatch: string }[] = [
  { id: "plan", label: "Plan", swatch: "var(--path)" },
  { id: "toolpath", label: "Toolpath", swatch: "var(--feedpath)" },
  { id: "stock", label: "Stock", swatch: "var(--stock)" },
  { id: "model", label: "Part", swatch: "var(--model)" },
  { id: "origins", label: "Origins", swatch: "var(--ok)" },
  { id: "probe", label: "Probe hits", swatch: "var(--warn)" },
  { id: "limits", label: "Limits", swatch: "var(--bad)" },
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
      <div className="seg bed-views" role="group" aria-label="Bed view">
        {VIEWS.map((v) => (
          <button key={v.id} className={view === v.id ? "on" : ""} aria-pressed={view === v.id} onClick={() => useUi.setState({ bedView: v.id })}>
            {v.label}
          </button>
        ))}
      </div>
      <div className="bed-chips" role="group" aria-label="Bed layers">
        {LAYERS.map((l) => (
          <button
            key={l.id}
            className={`chip ${layers[l.id] ? "on" : ""}`}
            aria-pressed={layers[l.id]}
            onClick={() => useUi.setState((s) => ({ layers: { ...s.layers, [l.id]: !s.layers[l.id] } }))}
          >
            <i className="sw" style={{ background: l.swatch }} />
            {l.label}
          </button>
        ))}
        <RotaryChip />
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
