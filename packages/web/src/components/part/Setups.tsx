import { workOriginName, type PartDetail, type Process, type Setup, type StockModel, type Vec3, type WcsSlot } from "@spindlemate/protocol";
import { NumIn, ProblemList } from "./bits.tsx";
import { editProcess, useEditor } from "./editorStore.ts";
import { NoProcess } from "./EmptyStates.tsx";
import { SaveBar } from "./Steps.tsx";
import { addSetup, localProblems, mergeProblems, removeSetup, replaceSetup, sharedWcs, WCS_SLOTS } from "./stepModel.ts";
import { gcodeFiles } from "./usePart.ts";

const ZERO: Vec3 = { x: 0, y: 0, z: 0 };

function VecIn({ label, tip, v, onChange }: { label: string; tip: string; v: Vec3; onChange: (v: Vec3) => void }) {
  return (
    <div className="pv-vec" title={tip}>
      <span className="lbl">{label}</span>
      {(["x", "y", "z"] as const).map((k) => (
        <NumIn key={k} label={`${label} ${k.toUpperCase()}`} placeholder={k.toUpperCase()} value={v[k]} onChange={(n) => onChange({ ...v, [k]: n ?? 0 })} />
      ))}
    </div>
  );
}

function StockEditor({ stock, onChange }: { stock: StockModel | undefined; onChange: (s: StockModel | undefined) => void }) {
  return (
    <div className="pv-stock">
      <label className="pv-field">
        <span className="lbl">Stock as measured</span>
        <select
          className="pv-in"
          value={stock?.kind ?? "none"}
          onChange={(e) => {
            const k = e.target.value;
            if (k === "box") onChange({ kind: "box", min: ZERO, max: { x: 50, y: 50, z: 20 } });
            else if (k === "cylinder") onChange({ kind: "cylinder", axis: "a", diameter: 32, length: 100, origin: ZERO });
            else onChange(undefined);
          }}
        >
          <option value="none">Not set (as the CAM file says)</option>
          <option value="box">Block</option>
          <option value="cylinder">Round bar</option>
        </select>
      </label>
      {stock?.kind === "box" && (
        <>
          <VecIn label="Low corner" tip="The block's corner with the smallest X, Y, Z (machine mm)" v={stock.min} onChange={(min) => onChange({ ...stock, min })} />
          <VecIn label="High corner" tip="The block's corner with the largest X, Y, Z (machine mm)" v={stock.max} onChange={(max) => onChange({ ...stock, max })} />
        </>
      )}
      {stock?.kind === "cylinder" && (
        <>
          <label className="pv-field">
            <span className="lbl">Along</span>
            <select className="pv-in" value={stock.axis} onChange={(e) => onChange({ ...stock, axis: e.target.value === "x" ? "x" : e.target.value === "y" ? "y" : "a" })}>
              <option value="x">X</option>
              <option value="y">Y</option>
              <option value="a">A (on the rotary)</option>
            </select>
          </label>
          <label className="pv-field">
            <span className="lbl">Diameter</span>
            <NumIn label="Diameter" value={stock.diameter} onChange={(n) => onChange({ ...stock, diameter: n ?? 0 })} />
          </label>
          <label className="pv-field">
            <span className="lbl">Length</span>
            <NumIn label="Length" value={stock.length} onChange={(n) => onChange({ ...stock, length: n ?? 0 })} />
          </label>
          <VecIn label="End-face centre" tip="Centre of the bar's end face, on its axis (machine mm)" v={stock.origin} onChange={(origin) => onChange({ ...stock, origin })} />
        </>
      )}
    </div>
  );
}

function SetupCard({ setup, index, process, problems, onChange }: { setup: Setup; index: number; process: Process; problems: string[] | undefined; onChange: (s: Setup) => void }) {
  const used = process.ops.map((o, i) => ({ o, i })).filter(({ o }) => o.setupId === setup.id);
  const shared = sharedWcs(process).find((c) => c.setupId === setup.id);
  return (
    <section className={`pv-card pv-setupcard${problems?.length ? " has-problem" : ""}`} aria-label={`Setup ${setup.name}`}>
      <div className="pv-setupcard-h">
        <span className="pv-n mono">{index + 1}</span>
        <input className="pv-in pv-title-in" aria-label="Setup name" value={setup.name} onChange={(e) => onChange({ ...setup, name: e.target.value })} />
        <select className="pv-in mono pv-wcs-in" aria-label="Work origin" title="The work origin this setup's zero is kept in" value={setup.wcs} onChange={(e) => onChange({ ...setup, wcs: e.target.value as WcsSlot })}>
          {WCS_SLOTS.map((w) => (
            <option key={w} value={w}>
              {workOriginName(w)} ({w})
            </option>
          ))}
        </select>
        <span className="sp" />
        <button
          className="ghost small"
          aria-label={`Remove setup ${setup.name}`}
          title={used.length ? "Its steps stay, outside any setup" : "Remove this setup"}
          disabled={process.setups.length === 1}
          onClick={() => editProcess((p) => removeSetup(p, index))}
        >
          Remove
        </button>
      </div>
      <ProblemList items={problems} />
      {shared?.zeroed && (
        <p className="pv-note">
          Shares {shared.wcs} with {shared.owner}. That's fine: this setup zeroes {shared.wcs} itself before it cuts.
        </p>
      )}
      <div className="pv-grid">
        <label className="pv-field">
          <span className="lbl">Fixture</span>
          <input className="pv-in" placeholder="e.g. vise, rotary chuck" value={setup.fixtureId ?? ""} onChange={(e) => onChange({ ...setup, fixtureId: e.target.value.trim() === "" ? undefined : e.target.value })} />
        </label>
        <label className="pv-field" title="Machine Z for safe moves in this setup; blank uses the controller's setting">
          <span className="lbl">Clearance Z</span>
          <NumIn label="Clearance Z" value={setup.clearanceZ} placeholder="controller default" onChange={(n) => onChange({ ...setup, clearanceZ: n })} />
        </label>
      </div>
      <StockEditor stock={setup.stock} onChange={(stock) => onChange({ ...setup, stock })} />
      <p className="pv-note">
        {used.length === 0 ? "No steps in this setup yet." : `Steps ${used.map(({ i }) => i + 1).join(", ")}: ${used.map(({ o }) => o.title).join(" → ")}`}
        {setup.model ? (
          <>
            {" "}
            · model <span className="mono">{setup.model.file}</span>
          </>
        ) : null}
      </p>
    </section>
  );
}

/** Setups section: how the stock is held, each with its own WCS slot. Shares Save with Steps. */
export function Setups({ part }: { part: PartDetail }) {
  const working = useEditor((s) => (s.partId === part.id ? s.working : undefined));
  const base = useEditor((s) => s.base);
  const serverProblems = useEditor((s) => s.problems);
  if (!working) return <NoProcess part={part} />;
  const problems = mergeProblems(serverProblems, { ...localProblems(working, gcodeFiles(part)), general: [], ops: {} });
  return (
    <div className="pv-setups">
      <p className="pv-lede">
        A setup is one way the stock is held, with its own work origin (G54, G55…) for its zero; steps run in the setup they belong to. Two setups can share a slot only if the later one zeroes it again (a probe or offset step) before it cuts.
      </p>
      {working.setups.map((s, i) => (
        <SetupCard key={i} setup={s} index={i} process={working} problems={problems.setups[s.id]} onChange={(n) => editProcess((p) => replaceSetup(p, i, n))} />
      ))}
      <div className="pv-acts left">
        <button className="small pv-add" onClick={() => editProcess(addSetup)}>
          + Add a setup
        </button>
      </div>
      <SaveBar part={part} working={working} base={base} problems={problems} />
    </div>
  );
}
