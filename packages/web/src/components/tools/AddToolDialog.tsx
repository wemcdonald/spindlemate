import { useEffect, useMemo, useState } from "react";
import { CUTTER_TYPES, MATERIAL_GROUPS, cutterTypeLabel, fmtMm, type CatalogCutter, type CutterType, type CuttingData, type MaterialGroup } from "@spindlemate/protocol";
import { addTool, closeAddTool, cuttingData, openAddTool, useCuttingTools } from "../../cuttingTools.ts";
import { errorMessage } from "../../api.ts";
import { useEscape } from "../shell/Popover.tsx";
import { CountStepper, Materials } from "./ToolList.tsx";
import "./tools.css";

/** The add-a-tool dialog: Makera's catalog, or a tool typed in. Mounted once in the app. */
export function AddToolHost() {
  const adding = useCuttingTools((s) => s.adding);
  useEscape(adding !== undefined, closeAddTool);
  if (!adding) return null;
  return (
    <div className="ct-bg" onMouseDown={(e) => e.target === e.currentTarget && closeAddTool()}>
      <div className="ct-dialog" role="dialog" aria-modal="true" aria-label={adding === "catalog" ? "Add from Makera's catalog" : "Add a custom tool"}>
        <div className="ct-dh">
          <div className="seg ct-mode" role="tablist" aria-label="How to add">
            <button role="tab" aria-selected={adding === "catalog"} className={adding === "catalog" ? "on" : ""} onClick={() => openAddTool("catalog")}>
              Makera's catalog
            </button>
            <button role="tab" aria-selected={adding === "custom"} className={adding === "custom" ? "on" : ""} onClick={() => openAddTool("custom")}>
              Custom tool
            </button>
          </div>
          <span className="sp" />
          <button className="ghost" aria-label="Close" onClick={closeAddTool}>
            ×
          </button>
        </div>
        {adding === "catalog" ? <CatalogPicker /> : <CustomForm />}
      </div>
    </div>
  );
}

function CatalogPicker() {
  const catalog = useCuttingTools((s) => s.catalog);
  const tools = useCuttingTools((s) => s.tools) ?? [];
  const [q, setQ] = useState("");
  const [type, setType] = useState<CutterType | "all">("all");
  const [metal, setMetal] = useState(false);
  const [sel, setSel] = useState<string | undefined>(undefined);
  const owned = useMemo(() => new Map(tools.filter((t) => t.catalogId).map((t) => [t.catalogId!, t.count])), [tools]);
  const types = useMemo(() => CUTTER_TYPES.filter((t) => catalog?.cutters.some((c) => c.type === t.type)), [catalog]);

  if (!catalog) return <p className="dim ct-pad">Reading Makera's catalog…</p>;
  if (!catalog.available && catalog.cutters.length === 0)
    return (
      <div className="ct-pad">
        <p>
          <b>Makera's catalog isn't available.</b>
        </p>
        <p className="dim small">{catalog.source}. It comes from Makera Studio on the controller's computer; install Studio there, or add the tool as a custom tool.</p>
        <button className="small" onClick={() => openAddTool("custom")}>
          Type in a custom tool
        </button>
      </div>
    );
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const list = catalog.cutters.filter((c) => (type === "all" || c.type === type) && (!metal || c.metal) && words.every((w) => `${c.name} ${c.group} ø${fmtMm(c.diameter)}`.toLowerCase().includes(w)));
  const cur = list.find((c) => c.catalogId === sel) ?? catalog.cutters.find((c) => c.catalogId === sel);

  return (
    <>
      <div className="ct-bar">
        <input type="search" autoFocus className="ct-find" placeholder="Find a cutter: 2mm, ball…" aria-label="Find a cutter" value={q} onChange={(e) => setQ(e.target.value)} />
        <select aria-label="Type" value={type} onChange={(e) => setType(e.target.value as CutterType | "all")}>
          <option value="all">All types</option>
          {types.map((t) => (
            <option key={t.type} value={t.type}>
              {t.label}
            </option>
          ))}
        </select>
        <label className="ct-check small">
          <input type="checkbox" checked={metal} onChange={(e) => setMetal(e.target.checked)} /> For metal
        </label>
        <span className="sp" />
        <span className="faint small" title={catalog.available ? undefined : catalog.source}>
          {catalog.available ? `${catalog.cutters.filter((c) => !c.builtIn).length} cutters · from Makera Studio` : "Makera Studio's cutters aren't available"}
        </span>
      </div>
      <div className="ct-split">
        <div className="ct-scroll">
          <table className="ct-table">
            <thead>
              <tr>
                <th>Cutter</th>
                <th className="num">Cuts</th>
                <th className="num">Flute</th>
                <th>For</th>
                <th className="num" />
              </tr>
            </thead>
            <tbody>
              {list.map((c) => {
                const have = owned.get(c.catalogId);
                return (
                  <tr key={c.catalogId} className={`pick ${c.catalogId === sel ? "sel" : ""}`} onClick={() => setSel(c.catalogId)} aria-selected={c.catalogId === sel}>
                    <td>
                      <b className="ct-name">{c.name}</b>
                    </td>
                    <td className="num mono">{c.type === "laser" ? <span className="faint">–</span> : `Ø${fmtMm(c.diameter)}`}</td>
                    <td className="num mono dim">{c.fluteLength !== undefined ? fmtMm(c.fluteLength) : "–"}</td>
                    <td>
                      <Materials list={c.materials} />
                    </td>
                    <td className="num">{have !== undefined ? <span className="ct-have">have {have}</span> : <span className="faint small">›</span>}</td>
                  </tr>
                );
              })}
              {list.length === 0 && (
                <tr>
                  <td colSpan={5} className="dim small">
                    No cutter matches.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        <div className="ct-detail">{cur ? <CutterDetail key={cur.catalogId} c={cur} have={owned.get(cur.catalogId)} /> : <p className="dim small">Pick a cutter to see Makera's cutting data and add it.</p>}</div>
      </div>
    </>
  );
}

function CutterDetail({ c, have }: { c: CatalogCutter; have: number | undefined }) {
  const [data, setData] = useState<CuttingData[] | string | undefined>(undefined);
  const [count, setCount] = useState(1);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (c.builtIn) setData([]);
    else cuttingData(c.catalogId).then(setData, (e: unknown) => setData(errorMessage(e)));
  }, [c.catalogId, c.builtIn]);
  const add = async () => {
    setBusy(true);
    const t = await addTool({ catalogId: c.catalogId, count });
    setBusy(false);
    if (t) closeAddTool();
  };
  return (
    <>
      <h3>{c.name}</h3>
      {c.type === "laser" ? (
        <p className="dim small">
          The Z1's laser. Makera Studio's cutter library doesn't list it, so this app offers it. Once it's in your tools, record the power and feed that worked for each material; the copilot starts
          from them.
        </p>
      ) : (
        <p className="dim small">
        {c.group}. Cuts Ø{fmtMm(c.diameter)}
        {c.shank !== undefined ? `, shank ${fmtMm(c.shank)} mm` : ""}
        {c.fluteLength !== undefined ? `, flute ${fmtMm(c.fluteLength)} mm` : ""}
        {c.angle !== undefined ? `, ${fmtMm(c.angle)}°` : ""}. {c.metal ? "Rated for metal." : "Not for metal."}
        </p>
      )}
      {c.type === "laser" ? null : typeof data === "string" ? (
        <p className="small" style={{ color: "var(--bad)" }}>
          {data}
        </p>
      ) : data === undefined ? (
        <p className="dim small">Reading cutting data…</p>
      ) : data.length === 0 ? (
        <p className="dim small">Makera gives no cutting data for it.</p>
      ) : (
        <>
          <table className="ct-feeds" aria-label="Makera's cutting data">
            <thead>
              <tr>
                <th>Material</th>
                <th className="num">rpm</th>
                <th className="num">Feed</th>
                <th className="num">Plunge</th>
                <th className="num">DOC</th>
                <th className="num">Step</th>
              </tr>
            </thead>
            <tbody>
              {data.map((d) => (
                <tr key={d.material}>
                  <td>{d.material}</td>
                  <td className="num mono">{d.rpm}</td>
                  <td className="num mono">{d.feed}</td>
                  <td className="num mono">{d.plunge}</td>
                  <td className="num mono">{d.stepDown}</td>
                  <td className="num mono">{d.stepOver}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="faint small">mm/min and mm. The copilot starts from these.</p>
        </>
      )}
      <div className="ct-addrow">
        {have !== undefined && <span className="ct-have">You have {have}</span>}
        <span>{have !== undefined ? "Add" : "Have"}</span>
        <CountStepper value={count} label="How many to add" onChange={(n) => setCount(Math.max(1, n))} />
        <span className="sp" />
        <button className="primary" disabled={busy} onClick={() => void add()}>
          {have !== undefined ? `Add ${count} more` : "Add to my tools"}
        </button>
      </div>
    </>
  );
}

function CustomForm() {
  const [name, setName] = useState("");
  const [type, setType] = useState<CutterType>("flat");
  const [dia, setDia] = useState("");
  const [shank, setShank] = useState("");
  const [flute, setFlute] = useState("");
  const [mats, setMats] = useState<MaterialGroup[]>([]);
  const [count, setCount] = useState(1);
  const [notes, setNotes] = useState("");
  const [busy, setBusy] = useState(false);
  const n = (s: string) => (s.trim() === "" ? undefined : Number(s));
  const d = n(dia);
  const laser = type === "laser";
  const bad = !name.trim() ? "Give it a name" : laser ? (d !== undefined && !(d >= 0) ? "Spot size is in mm" : undefined) : d === undefined || !(d > 0) ? "Give its cutting diameter" : undefined;
  const submit = async () => {
    if (bad) return;
    setBusy(true);
    const t = await addTool({ name: name.trim(), type, diameter: laser ? (d ?? 0) : d!, shank: n(shank), fluteLength: n(flute), materials: mats, count, notes: notes.trim() || undefined });
    setBusy(false);
    if (t) closeAddTool();
  };
  return (
    <form
      className="ct-form"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <label>
        <span>Name</span>
        <input autoFocus value={name} placeholder={'Amana 46200 1/8" 2F upcut'} onChange={(e) => setName(e.target.value)} />
      </label>
      <label>
        <span>Type</span>
        <select value={type} onChange={(e) => setType(e.target.value as CutterType)}>
          {CUTTER_TYPES.map((t) => (
            <option key={t.type} value={t.type}>
              {t.label}
            </option>
          ))}
        </select>
      </label>
      <div className="ct-sizes">
        <label>
          <span>{laser ? "Spot Ø (mm, optional)" : "Cutting Ø (mm)"}</span>
          <input inputMode="decimal" value={dia} onChange={(e) => setDia(e.target.value)} />
        </label>
        <label>
          <span>Shank (mm)</span>
          <input inputMode="decimal" value={shank} onChange={(e) => setShank(e.target.value)} />
        </label>
        <label>
          <span>Flute length (mm)</span>
          <input inputMode="decimal" value={flute} onChange={(e) => setFlute(e.target.value)} />
        </label>
      </div>
      <fieldset className="ct-matpick">
        <legend>For</legend>
        {MATERIAL_GROUPS.map((m) => (
          <label key={m.group} className="ct-check">
            <input type="checkbox" checked={mats.includes(m.group)} onChange={(e) => setMats(e.target.checked ? [...mats, m.group] : mats.filter((x) => x !== m.group))} /> {m.label}
          </label>
        ))}
      </fieldset>
      <label>
        <span>Notes</span>
        <input value={notes} placeholder="Where it is, coating, anything the copilot should know" onChange={(e) => setNotes(e.target.value)} />
      </label>
      <div className="ct-addrow">
        <span>Have</span>
        <CountStepper value={count} label="How many you have" onChange={setCount} />
        <span className="sp" />
        {bad && <span className="faint small">{bad}</span>}
        <button type="submit" className="primary" disabled={busy || bad !== undefined}>
          Add {cutterTypeLabel(type).toLowerCase()}
        </button>
      </div>
    </form>
  );
}
