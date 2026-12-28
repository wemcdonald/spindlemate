import { useEffect, useState } from "react";
import {
  MATERIAL_GROUPS,
  laserSettingText,
  materialLabel,
  type CuttingTool,
  type LaserSetting,
  type MaterialGroup,
} from "@spindlemate/protocol";
import { patchTool } from "../../cuttingTools.ts";

interface Draft {
  material: MaterialGroup;
  use: string;
  power: string;
  feed: string;
  passes: string;
  notes: string;
}

const toDraft = (l: LaserSetting): Draft => ({
  material: l.material,
  use: l.use ?? "",
  power: String(l.power),
  feed: String(l.feed),
  passes: String(l.passes),
  notes: l.notes ?? "",
});
const blank = (): Draft => ({
  material: "pcb",
  use: "",
  power: "",
  feed: "",
  passes: "1",
  notes: "",
});

function fromDraft(d: Draft): LaserSetting | string {
  const power = Number(d.power),
    feed = Number(d.feed),
    passes = Number(d.passes || "1");
  if (!(power >= 1 && power <= 100))
    return "Power is a percentage from 1 to 100";
  if (!(feed > 0)) return "Give the feed in mm/min";
  if (!Number.isInteger(passes) || passes < 1)
    return "Passes is a whole number, 1 or more";
  return {
    material: d.material,
    use: d.use.trim() || undefined,
    power,
    feed,
    passes,
    notes: d.notes.trim() || undefined,
  };
}

/** One line per setting, for the narrow side tab. */
export function LaserSummary({ tool }: { tool: CuttingTool }) {
  const list = tool.laser ?? [];
  if (list.length === 0) return <small>No settings recorded yet</small>;
  return (
    <>
      {list.map((l, i) => (
        <small key={i}>
          {materialLabel(l.material)}
          {l.use ? ` (${l.use})` : ""}: {laserSettingText(l)}
        </small>
      ))}
    </>
  );
}

/**
 * The laser's settings that worked, per material: power %, feed, passes. Edited in place; Save
 * sends the whole list.
 */
export function LaserSettings({
  tool,
  off,
}: {
  tool: CuttingTool;
  off: boolean;
}) {
  const saved = tool.laser ?? [];
  const [rows, setRows] = useState<Draft[]>(() => saved.map(toDraft));
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!dirty) setRows((tool.laser ?? []).map(toDraft));
  }, [tool.laser, dirty]);
  const parsed = rows.map(fromDraft);
  const bad = parsed.findIndex((p) => typeof p === "string");
  const set = (i: number, patch: Partial<Draft>) => {
    setRows(rows.map((r, k) => (k === i ? { ...r, ...patch } : r)));
    setDirty(true);
  };
  const save = async () => {
    if (bad >= 0) return;
    setBusy(true);
    await patchTool(tool.id, { laser: parsed as LaserSetting[] });
    setBusy(false);
    setDirty(false);
  };
  return (
    <div className="ct-laser" aria-label={`Laser settings for ${tool.name}`}>
      <table className="ct-feeds">
        <thead>
          <tr>
            <th>Material</th>
            <th>For</th>
            <th className="num">Power %</th>
            <th className="num">Feed mm/min</th>
            <th className="num">Passes</th>
            <th>Notes</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i}>
              <td>
                <select
                  aria-label="Material"
                  value={r.material}
                  disabled={off}
                  onChange={(e) =>
                    set(i, { material: e.target.value as MaterialGroup })
                  }
                >
                  {MATERIAL_GROUPS.map((m) => (
                    <option key={m.group} value={m.group}>
                      {m.label}
                    </option>
                  ))}
                </select>
              </td>
              <td>
                <input
                  aria-label="What it's for"
                  placeholder="silkscreen on FR4"
                  value={r.use}
                  disabled={off}
                  onChange={(e) => set(i, { use: e.target.value })}
                />
              </td>
              <td className="num">
                <input
                  className="mono"
                  aria-label="Power %"
                  inputMode="decimal"
                  value={r.power}
                  disabled={off}
                  onChange={(e) => set(i, { power: e.target.value })}
                />
              </td>
              <td className="num">
                <input
                  className="mono"
                  aria-label="Feed mm/min"
                  inputMode="decimal"
                  value={r.feed}
                  disabled={off}
                  onChange={(e) => set(i, { feed: e.target.value })}
                />
              </td>
              <td className="num">
                <input
                  className="mono"
                  aria-label="Passes"
                  inputMode="numeric"
                  value={r.passes}
                  disabled={off}
                  onChange={(e) => set(i, { passes: e.target.value })}
                />
              </td>
              <td>
                <input
                  aria-label="Notes"
                  value={r.notes}
                  disabled={off}
                  onChange={(e) => set(i, { notes: e.target.value })}
                />
              </td>
              <td className="num">
                <button
                  className="ghost small"
                  aria-label="Remove this setting"
                  disabled={off}
                  onClick={() => {
                    setRows(rows.filter((_, k) => k !== i));
                    setDirty(true);
                  }}
                >
                  ×
                </button>
              </td>
            </tr>
          ))}
          {rows.length === 0 && (
            <tr>
              <td colSpan={7} className="dim small">
                No settings yet. Add the power and feed that worked for each
                material, so the copilot can start from them.
              </td>
            </tr>
          )}
        </tbody>
      </table>
      <div className="ct-addrow">
        <button
          className="small"
          disabled={off}
          onClick={() => {
            setRows([...rows, blank()]);
            setDirty(true);
          }}
        >
          + Add setting
        </button>
        <span className="sp" />
        {dirty && bad >= 0 && (
          <span className="faint small">
            Row {bad + 1}: {parsed[bad] as string}
          </span>
        )}
        {dirty && (
          <>
            <button
              className="small"
              disabled={busy}
              onClick={() => {
                setRows(saved.map(toDraft));
                setDirty(false);
              }}
            >
              Undo
            </button>
            <button
              className="small primary"
              disabled={off || busy || bad >= 0}
              onClick={() => void save()}
            >
              Save settings
            </button>
          </>
        )}
      </div>
    </div>
  );
}
