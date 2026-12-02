import { useState } from "react";
import type { Process, Setup, StockModel, Vec3, WcsSlot } from "@mc/protocol";
import { useProjectStore } from "../../projectStore.ts";
import { send } from "../../ws.ts";
import { num } from "./runUtil.ts";
import "./run.css";

const WCS: WcsSlot[] = ["G54", "G55", "G56", "G57", "G58", "G59"];

/** Number input that keeps its own text while typing and reports parsed values (undefined when empty/invalid). */
function NumIn({ value, onChange, placeholder }: { value: number | undefined; onChange: (v: number | undefined) => void; placeholder?: string }) {
  const [text, setText] = useState(value === undefined ? "" : String(value));
  return (
    <input
      className="rn-in mono"
      inputMode="decimal"
      placeholder={placeholder}
      value={text}
      onChange={(e) => {
        setText(e.target.value);
        const t = e.target.value.trim();
        const n = t === "" ? undefined : Number(t);
        onChange(n !== undefined && Number.isFinite(n) ? n : undefined);
      }}
    />
  );
}

function VecIn({ label, tip, v, onChange }: { label: string; tip: string; v: Vec3; onChange: (v: Vec3) => void }) {
  return (
    <div className="rn-vec">
      <span className="rn-lbl" title={tip}>{label}</span>
      {(["x", "y", "z"] as const).map((k) => (
        <NumIn key={k} placeholder={k.toUpperCase()} value={v[k]} onChange={(n) => onChange({ ...v, [k]: n ?? 0 })} />
      ))}
    </div>
  );
}

const ZERO: Vec3 = { x: 0, y: 0, z: 0 };

function StockEditor({ stock, onChange }: { stock: StockModel | undefined; onChange: (s: StockModel | undefined) => void }) {
  const kind = stock?.kind ?? "none";
  return (
    <div className="rn-stock">
      <label>
        <span className="rn-lbl">Stock model</span>
        <select
          className="rn-in"
          value={kind}
          onChange={(e) => {
            const k = e.target.value;
            if (k === "box") onChange({ kind: "box", min: ZERO, max: { x: 50, y: 50, z: 20 } });
            else if (k === "cylinder") onChange({ kind: "cylinder", axis: "a", diameter: 32, length: 100, origin: ZERO });
            else onChange(undefined);
          }}
        >
          <option value="none">None (as CAM)</option>
          <option value="box">Box</option>
          <option value="cylinder">Cylinder (bar)</option>
        </select>
      </label>
      {stock?.kind === "box" && (
        <>
          <VecIn label="min" tip="Stock box corner with the smallest X, Y, Z (machine mm)" v={stock.min} onChange={(min) => onChange({ ...stock, min })} />
          <VecIn label="max" tip="Stock box corner with the largest X, Y, Z (machine mm)" v={stock.max} onChange={(max) => onChange({ ...stock, max })} />
        </>
      )}
      {stock?.kind === "cylinder" && (
        <>
          <label>
            <span className="rn-lbl" title="Axis the bar lies along (A = on the rotary)">Axis</span>
            <select className="rn-in" value={stock.axis} onChange={(e) => onChange({ ...stock, axis: e.target.value as "x" | "y" | "a" })}>
              <option value="x">X</option>
              <option value="y">Y</option>
              <option value="a">A (rotary)</option>
            </select>
          </label>
          <label>
            <span className="rn-lbl" title="Bar diameter (mm)">Diameter</span>
            <NumIn value={stock.diameter} onChange={(n) => onChange({ ...stock, diameter: n ?? 0 })} />
          </label>
          <label>
            <span className="rn-lbl" title="Bar length along its axis (mm)">Length</span>
            <NumIn value={stock.length} onChange={(n) => onChange({ ...stock, length: n ?? 0 })} />
          </label>
          <VecIn label="origin" tip="Centre of the bar's end face, on its axis (machine mm)" v={stock.origin} onChange={(origin) => onChange({ ...stock, origin })} />
        </>
      )}
    </div>
  );
}

function SetupCard({ setup, usedBy, onChange }: { setup: Setup; usedBy: string[]; onChange: (s: Setup) => void }) {
  return (
    <div className="rn-setup">
      <div className="rn-setup-grid">
        <label className="rn-form-wide">
          <span className="rn-lbl">Name</span>
          <input className="rn-in" value={setup.name} onChange={(e) => onChange({ ...setup, name: e.target.value })} />
        </label>
        <label>
          <span className="rn-lbl" title="Optional fixture identifier for this setup">Fixture</span>
          <input
            className="rn-in"
            placeholder="none"
            value={setup.fixtureId ?? ""}
            onChange={(e) => onChange({ ...setup, fixtureId: e.target.value.trim() === "" ? undefined : e.target.value })}
          />
        </label>
        <label>
          <span className="rn-lbl" title="Work coordinate system (G54-G59) this setup's offsets are stored in">WCS slot</span>
          <select className="rn-in mono" value={setup.wcs} onChange={(e) => onChange({ ...setup, wcs: e.target.value as WcsSlot })}>
            {WCS.map((w) => (
              <option key={w}>{w}</option>
            ))}
          </select>
        </label>
        <label>
          <span className="rn-lbl" title="Safe Z height for rapid moves in this setup; blank uses the global value">Clearance Z</span>
          <NumIn value={setup.clearanceZ} placeholder="global" onChange={(n) => onChange({ ...setup, clearanceZ: n })} />
        </label>
      </div>
      <StockEditor stock={setup.stock} onChange={(stock) => onChange({ ...setup, stock })} />
      {usedBy.length > 0 && <div className="rn-faint rn-setup-used">Used by {usedBy.join(", ")}</div>}
    </div>
  );
}

function slotConflicts(setups: Setup[]): string[] {
  const seen = new Map<WcsSlot, string>();
  const out: string[] = [];
  for (const s of setups) {
    const prev = seen.get(s.wcs);
    if (prev !== undefined) out.push(`${s.wcs} is used by both "${prev}" and "${s.name}"`);
    else seen.set(s.wcs, s.name);
  }
  return out;
}

function Editor({ process }: { process: Process }) {
  const [setups, setSetups] = useState<Setup[]>(process.setups);
  const dirty = JSON.stringify(setups) !== JSON.stringify(process.setups);
  const conflicts = slotConflicts(setups);
  return (
    <div>
      {setups.length === 0 && <div className="rn-empty">This process has no setups.</div>}
      {setups.map((s, i) => (
        <SetupCard
          key={s.id}
          setup={s}
          usedBy={process.ops.filter((o) => o.setupId === s.id).map((o) => o.label)}
          onChange={(n) => setSetups(setups.map((x, j) => (j === i ? n : x)))}
        />
      ))}
      {conflicts.map((c) => (
        <div key={c} className="rn-note">
          <b>Slot clash:</b> {c}. Each setup should own its WCS slot so one can't overwrite the other's zero.
        </div>
      ))}
      <div className="rn-actions rn-left">
        <button disabled={!dirty} title="Discard unsaved edits to the setups" onClick={() => setSetups(process.setups)}>
          Revert
        </button>
        <button className="rn-primary" disabled={!dirty} title="Save these setups to the process" onClick={() => send({ type: "processSave", process: { ...process, setups } })}>
          Save setups
        </button>
        <span className="rn-faint mono">{process.name} v{process.version}</span>
      </div>
    </div>
  );
}

export function SetupPanel() {
  const processes = useProjectStore((s) => s.processes);
  const part = useProjectStore((s) => s.part);
  const list = Object.values(processes).filter((p) => part === undefined || p.partId === undefined || p.partId === part.id);
  const [pick, setPick] = useState<string | undefined>(undefined);
  const process = list.find((p) => p.id === pick) ?? list[0];
  if (!process) {
    return (
      <div className="rn-panel">
        <div className="rn-empty">No process loaded. Open a part with a process to edit its setups.</div>
      </div>
    );
  }
  return (
    <div className="rn-panel">
      <div className="rn-toolbar">
        {list.length > 1 ? (
          <select className="rn-in" value={process.id} onChange={(e) => setPick(e.target.value)}>
            {list.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name} v{p.version}
              </option>
            ))}
          </select>
        ) : (
          <b>{process.name}</b>
        )}
        <span className="rn-lbl">{process.setups.length} setup{process.setups.length === 1 ? "" : "s"} · {num(process.ops.length, 0)} ops</span>
      </div>
      {/* key remounts the editor (and drops local edits) when the process or its saved setups change */}
      <Editor key={`${process.id}:${process.version}:${JSON.stringify(process.setups).length}`} process={process} />
    </div>
  );
}
