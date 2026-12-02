import { useEffect, useState } from "react";
import { useRotaryOn } from "../../bed/useBedScene.ts";
import type { OffsetChange, ReadoutExplanation, WcsName } from "@mc/protocol";
import { useLive, useCommandBlock } from "../../live.ts";
import { usePlanRunning } from "../../plans.ts";
import { useStore, type ReadoutAxis } from "../../store.ts";
import { fmt3 } from "../../util.ts";
import { send } from "../../ws.ts";

const WCS: readonly WcsName[] = ["G54", "G55", "G56", "G57", "G58", "G59"];
const AXES: readonly ReadoutAxis[] = ["x", "y", "z", "a"];

function WcsChips() {
  const active = useStore((s) => s.activeWcs) ?? "G54";
  const known = useStore((s) => s.activeWcs !== undefined);
  const block = useCommandBlock();
  const planRunning = usePlanRunning();
  const off = block ?? (planRunning ? "A plan is running" : undefined);
  return (
    <div className="wcs" role="group" aria-label="Work coordinate system" title="Work coordinate system (WCS): which saved work offset the readout uses">
      {WCS.map((w) => (
        <button
          key={w}
          className={w === active ? "on" : ""}
          aria-pressed={w === active}
          disabled={off !== undefined && w !== active}
          title={off ?? (w === active ? `${w} is active${known ? "" : " (assumed: $G not read yet)"}` : `Switch to ${w}`)}
          onClick={() => {
            if (w !== active) send({ type: "command", line: w });
            send({ type: "command", line: "$G" });
          }}
        >
          {w}
        </button>
      ))}
    </div>
  );
}

function changeText(c: OffsetChange): string {
  const d = c.diffs.map((x) => `${x.target} ${x.before?.toFixed(3) ?? "?"} → ${x.after?.toFixed(3) ?? "?"}`).join(", ");
  const by =
    c.cause.kind === "command"
      ? `by ${c.cause.line} (${c.cause.source})`
      : c.cause.kind === "plan"
        ? `by plan step ${c.cause.step + 1}`
        : c.cause.kind === "op"
          ? `by op ${c.cause.opId}`
          : "with no command from us (unexplained)";
  return `${d} ${by} at ${new Date(c.ts).toLocaleTimeString()}`;
}

/** Local derivation when the server has no `explainReadout`: work = machine − WCS − TLO. */
function localExplain(axis: ReadoutAxis): ReadoutExplanation | undefined {
  const s = useStore.getState();
  const st = s.status;
  if (!st) return undefined;
  const machine = st.mpos[axis];
  const work = st.wpos[axis];
  if (machine === undefined || work === undefined || Number.isNaN(machine) || Number.isNaN(work)) return undefined;
  const wcsName = s.activeWcs ?? "G54";
  const tlo = axis === "z" ? (s.toolState?.tlo ?? st.tool?.tlo ?? 0) : 0;
  const fromDump = s.wcsOffsets[wcsName]?.[axis];
  const wcs = fromDump ?? machine - work - tlo;
  const lastChanges = s.offsetChanges.filter((c) => c.diffs.some((d) => d.target.toUpperCase() === `${wcsName}.${axis.toUpperCase()}` || (axis === "z" && /^(TLO|REFMZ|TOOLMZ)$/i.test(d.target)))).slice(-3).reverse();
  const eq = `${fmt3(machine)} machine − (${fmt3(wcs)}) ${wcsName}${axis === "z" ? ` − ${fmt3(tlo)} TLO` : ""} = ${fmt3(machine - wcs - tlo)}`;
  return { axis, work, machine, wcs: { name: wcsName, value: wcs }, tlo, equation: eq, lastChanges };
}

function Explain({ axis, onClose }: { axis: ReadoutAxis; onClose: () => void }) {
  const server = useStore((s) => s.explanations[axis]);
  // subscribe to status so the live terms re-render
  useStore((s) => s.status);
  const dumpKnown = useStore((s) => s.wcsOffsets[s.activeWcs ?? "G54"] !== undefined);
  const [waited, setWaited] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setWaited(true), 1500);
    return () => clearTimeout(t);
  }, []);
  const local = localExplain(axis);
  const ex = server ?? local;
  const A = axis.toUpperCase();
  return (
    <div className="explain" role="dialog" aria-label={`Why ${A} reads this`}>
      <div className="explain-h">
        <span className="lbl">Why {A} reads {fmt3(ex?.work)}</span>
        <button className="link" onClick={onClose} aria-label="Close explanation" title="Close explanation">✕</button>
      </div>
      {ex ? (
        <>
          <div className="eq">
            {fmt3(ex.machine)} <span className="t">machine</span> − ({fmt3(ex.wcs.value)}) <span className="t">{ex.wcs.name}</span>
            {axis === "z" && (
              <>
                {" "}− {fmt3(ex.tlo)} <span className="t">TLO</span>
              </>
            )}
          </div>
          {ex.lastChanges.length > 0 ? (
            <ul className="chg">
              {ex.lastChanges.map((c) => (
                <li key={c.id} className={c.cause.kind === "unexplained" ? "warn-t" : ""}>
                  Last change: <b>{changeText(c)}</b>
                </li>
              ))}
            </ul>
          ) : (
            <div className="chg">No recorded changes to these terms this session.</div>
          )}
          {!server && (
            <div className="chg faint">
              {waited ? "Server explanation unavailable; " : "Asking the server… "}
              derived from the status report{dumpKnown ? " and the last $# read" : " (WCS term = machine − work − TLO)"}.
            </div>
          )}
        </>
      ) : (
        <div className="chg">No position data yet.</div>
      )}
    </div>
  );
}

export function Dro() {
  const status = useStore((s) => s.status);
  const live = useLive();
  const link = useStore((s) => s.link);
  const [open, setOpen] = useState<ReadoutAxis | undefined>(undefined);
  const rotary = useRotaryOn();
  // A shows in 4th-axis mode (even at 0°), or whenever it reads something other than 0
  const hasA = status !== undefined && status.wpos.a !== undefined && !Number.isNaN(status.wpos.a) && (rotary.on || status.wpos.a !== 0);
  const axes = AXES.filter((a) => a !== "a" || hasA);
  const toggle = (a: ReadoutAxis) => {
    if (open === a) return setOpen(undefined);
    setOpen(a);
    if (link === "open") send({ type: "explainReadout", axis: a });
  };
  return (
    <div className={`dro-sec ${live.level !== "live" ? "stale" : ""}`}>
      <div className="sec-h">
        <span className="lbl nowrap" title="Big number: work position (relative to the active WCS). Small number: machine position.">Work · machine</span>
        <WcsChips />
      </div>
      <div className="dro">
        {axes.map((a) => (
          <div key={a} className="dro-row">
            <span className="ax" title={a === "a" ? "A axis (rotary), degrees" : `${a.toUpperCase()} axis, mm`}>{a.toUpperCase()}</span>
            <button className={`w ${open === a ? "sel" : ""}`} onClick={() => toggle(a)} aria-expanded={open === a} title={`Work ${a.toUpperCase()} position. Click to see how it is derived (machine, WCS, TLO).`} aria-label={`${a.toUpperCase()} work ${fmt3(status?.wpos[a])}. Explain`}>
              {fmt3(status?.wpos[a])}
            </button>
            <span className="m" title="Machine position">{fmt3(status?.mpos[a])}</span>
          </div>
        ))}
      </div>
      {open && <Explain axis={open} onClose={() => setOpen(undefined)} />}
      {live.level !== "live" && (
        <div className="stale-note" role="status">
          {live.level === "lost" ? live.label : "Stale"} · {live.seen}
        </div>
      )}
    </div>
  );
}
