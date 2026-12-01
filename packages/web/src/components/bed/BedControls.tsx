import { useStore } from "../../store.ts";
import { useUi, type BedView, type LayerId } from "../../ui.ts";

const VIEWS: { id: BedView; label: string }[] = [
  { id: "top", label: "Top" },
  { id: "front", label: "Front" },
  { id: "3d", label: "3D" },
];

const LAYERS: { id: LayerId; label: string; swatch: string }[] = [
  { id: "plan", label: "Plan", swatch: "var(--path)" },
  { id: "toolpath", label: "Toolpath", swatch: "var(--feedpath)" },
  { id: "stock", label: "Stock", swatch: "var(--stock)" },
  { id: "origins", label: "Origins", swatch: "var(--ok)" },
  { id: "probe", label: "Probe hits", swatch: "var(--warn)" },
  { id: "limits", label: "Limits", swatch: "var(--bad)" },
];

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
