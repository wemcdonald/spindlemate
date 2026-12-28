import { Fragment, useState } from "react";
import { CUTTER_TYPES, cutterTypeLabel, fmtMm, materialLabel, type CuttingTool, type MaterialGroup } from "@spindlemate/protocol";
import { openAddTool, patchTool, removeTool, useCuttingTools } from "../../cuttingTools.ts";
import { useStore } from "../../store.ts";
import { LaserSettings, LaserSummary } from "./LaserSettings.tsx";
import "./tools.css";

export function Materials({ list }: { list: readonly MaterialGroup[] }) {
  if (list.length === 0) return <span className="faint small">any</span>;
  return (
    <span className="ct-mats">
      {list.map((m) => (
        <span key={m} className={`ct-mat ${m === "aluminum" || m === "copper" ? "metal" : ""}`}>
          {materialLabel(m)}
        </span>
      ))}
    </span>
  );
}

/** − n + for how many of a tool Will has. */
export function CountStepper({ value, onChange, label, disabled }: { value: number; onChange: (n: number) => void; label: string; disabled?: boolean | undefined }) {
  return (
    <span className={`ct-step ${value === 0 ? "zero" : ""}`} role="group" aria-label={label}>
      <button type="button" aria-label={`One fewer: ${label}`} disabled={disabled || value <= 0} onClick={() => onChange(value - 1)}>
        −
      </button>
      <b aria-live="polite">{value}</b>
      <button type="button" aria-label={`One more: ${label}`} disabled={disabled || value >= 999} onClick={() => onChange(value + 1)}>
        +
      </button>
    </span>
  );
}

type Show = "all" | "stock" | "out";

function matches(t: CuttingTool, q: string): boolean {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const hay = `${t.name} ${cutterTypeLabel(t.type)} ${t.materials.map(materialLabel).join(" ")} ${fmtMm(t.diameter)}mm ø${fmtMm(t.diameter)} ${t.materials.some((m) => m === "aluminum" || m === "copper") ? "metal" : ""}`.toLowerCase();
  return words.every((w) => hay.includes(w));
}

function RemoveButton({ tool }: { tool: CuttingTool }) {
  const [asking, setAsking] = useState(false);
  if (asking)
    return (
      <span className="ct-confirm">
        <span className="small dim">Remove?</span>
        <button className="danger small" onClick={() => void removeTool(tool.id)}>
          Yes
        </button>
        <button className="small" onClick={() => setAsking(false)}>
          No
        </button>
      </span>
    );
  return (
    <button className="ghost small ct-remove" aria-label={`Remove ${tool.name}`} title="Remove it from the list" onClick={() => setAsking(true)}>
      ×
    </button>
  );
}

/**
 * Will's cutting tools grouped by type, each with − n +. `compact`: the side tab (one column of
 * text, no remove); otherwise the wide table of Settings → Cutting tools.
 */
export function ToolList({ compact }: { compact: boolean }) {
  const tools = useCuttingTools((s) => s.tools);
  const off = useStore((s) => s.link !== "open");
  const [q, setQ] = useState("");
  const [show, setShow] = useState<Show>("all");
  if (tools === undefined) return <p className="dim small ct-pad">Loading your tools…</p>;
  const out = tools.filter((t) => t.count === 0).length;
  const shown = tools.filter((t) => (show === "all" || (show === "out" ? t.count === 0 : t.count > 0)) && matches(t, q));
  const groups = CUTTER_TYPES.map((g) => ({ ...g, items: shown.filter((t) => t.type === g.type).sort((a, b) => a.diameter - b.diameter || a.name.localeCompare(b.name)) })).filter((g) => g.items.length > 0);
  const setCount = (t: CuttingTool, n: number) => void patchTool(t.id, { count: n });

  return (
    <div className={`ct ${compact ? "compact" : ""}`}>
      <div className="ct-bar">
        <input type="search" className="ct-find" placeholder={compact ? "Find a tool" : "Find a tool: 2mm, ball, metal…"} aria-label="Find a tool" value={q} onChange={(e) => setQ(e.target.value)} />
        {!compact && tools.length > 0 && (
          <div className="seg ct-seg" role="radiogroup" aria-label="Show">
            {(
              [
                ["all", `All ${tools.length}`],
                ["stock", `In stock ${tools.length - out}`],
                ["out", `Out ${out}`],
              ] as [Show, string][]
            ).map(([k, l]) => (
              <button key={k} role="radio" aria-checked={show === k} className={show === k ? "on" : ""} onClick={() => setShow(k)}>
                {l}
              </button>
            ))}
          </div>
        )}
        <span className="sp" />
        {!compact && (
          <button className="small" disabled={off} onClick={() => openAddTool("custom")}>
            + Custom tool
          </button>
        )}
        <button className="small primary" disabled={off} onClick={() => openAddTool("catalog")}>
          {compact ? "+ Add" : "+ Add from Makera's catalog"}
        </button>
      </div>
      {tools.length === 0 ? (
        <div className="ct-empty">
          <b>No tools listed yet.</b>
          <p className="dim small">Add the end mills, drills, bits and laser you own, and how many. The copilot plans with them, and files that need a tool you don't have get a warning before they run.</p>
        </div>
      ) : groups.length === 0 ? (
        <p className="dim small ct-pad">No tool matches.</p>
      ) : (
        <table className="ct-table">
          {!compact && (
            <thead>
              <tr>
                <th>Tool</th>
                <th className="num">Cuts</th>
                <th className="num">Shank</th>
                <th className="num">Flute</th>
                <th>For</th>
                <th className="num">Have</th>
                <th />
              </tr>
            </thead>
          )}
          {groups.map((g) => (
            <tbody key={g.type}>
              <tr className="ct-gh">
                <td colSpan={compact ? 2 : 7}>{g.label}</td>
              </tr>
              {g.items.map((t) => (
                <Fragment key={t.id}>
                <tr className={t.count === 0 ? "out" : ""} title={t.notes}>
                  {compact ? (
                    <>
                      <td>
                        <b className="ct-name">{t.name}</b>
                        {t.source === "custom" && <span className="ct-src">custom</span>}
                        {t.type === "laser" ? (
                          <LaserSummary tool={t} />
                        ) : (
                          <small>
                            Ø{fmtMm(t.diameter)}
                            {t.fluteLength !== undefined ? ` · ${fmtMm(t.fluteLength)} mm flute` : ""} · <Materials list={t.materials} />
                          </small>
                        )}
                      </td>
                      <td className="num">
                        <CountStepper value={t.count} label={t.name} disabled={off} onChange={(n) => setCount(t, n)} />
                      </td>
                    </>
                  ) : (
                    <>
                      <td>
                        <b className="ct-name">{t.name}</b>
                        {t.source === "custom" && <span className="ct-src">custom</span>}
                      </td>
                      <td className="num mono">{t.type === "laser" ? <span className="faint">–</span> : `Ø${fmtMm(t.diameter)}`}</td>
                      <td className="num mono dim">{t.shank !== undefined ? fmtMm(t.shank) : "–"}</td>
                      <td className="num mono dim">{t.fluteLength !== undefined ? fmtMm(t.fluteLength) : "–"}</td>
                      <td>
                        <Materials list={t.materials} />
                      </td>
                      <td className="num">
                        <CountStepper value={t.count} label={t.name} disabled={off} onChange={(n) => setCount(t, n)} />
                      </td>
                      <td className="num">
                        <RemoveButton tool={t} />
                      </td>
                    </>
                  )}
                </tr>
                {!compact && t.type === "laser" && (
                  <tr className="ct-laser-row">
                    <td colSpan={7}>
                      <LaserSettings tool={t} off={off} />
                    </td>
                  </tr>
                )}
                </Fragment>
              ))}
            </tbody>
          ))}
        </table>
      )}
    </div>
  );
}
