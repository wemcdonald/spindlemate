import { useEffect, useRef, useState } from "react";
import { useRotaryOn } from "../../bed/useBedScene.ts";
import { codeInfo, offsetTargetName, workOriginName, type OffsetChange, type ReadoutExplanation, type WcsName } from "@spindlemate/protocol";
import { useLive, useCommandBlock, useMotionBlock } from "../../live.ts";
import { usePlanRunning } from "../../plans.ts";
import { useStore, type ReadoutAxis } from "../../store.ts";
import { fmt3 } from "../../util.ts";
import { send } from "../../ws.ts";
import { originDetail, originRows, originUse, originValues } from "../../workOrigins.ts";
import { useRunOrigin, zeroOrigin, type RunOrigin } from "../../origin.ts";
import { useOpenPart, usePartProcess } from "../part/usePart.ts";
import { Code } from "../shell/Code.tsx";
import { Popover } from "../shell/Popover.tsx";

const AXES: readonly ReadoutAxis[] = ["x", "y", "z", "a"];

/**
 * The active work origin (G54 …) as one picker: human name first, the code as a tag. Its list
 * shows what each slot holds (the open Part's setups, values a probe file stores) and its values.
 */
function WorkOriginPicker() {
  const active = useStore((s) => s.activeWcs) ?? "G54";
  const known = useStore((s) => s.activeWcs !== undefined);
  const offsets = useStore((s) => s.wcsOffsets);
  const process = usePartProcess(useOpenPart());
  const block = useCommandBlock();
  const planRunning = usePlanRunning();
  const off = block ?? (planRunning ? "A plan is running" : undefined);
  const [open, setOpen] = useState(false);
  const [more, setMore] = useState(false);
  const btn = useRef<HTMLButtonElement>(null);
  const rows = originRows(offsets, process);
  const cur = rows.find((r) => r.wcs === active);
  const use = cur ? originUse(cur) : "";
  const shown = rows.filter((r) => !r.extended || more || r.set || r.uses.length > 0 || r.wcs === active);
  const hidden = rows.length - shown.length;
  return (
    <>
      <button
        ref={btn}
        className="wo-btn"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`Work origin: ${cur?.name ?? active}${use ? `, ${use}` : ""} (${active}). Change`}
        title={`The saved zero point the readout and programs use${known ? "" : " (assumed: not read from the machine yet)"}`}
        onClick={() => setOpen(!open)}
      >
        {use && <span className="lbl">Work origin</span>}
        <b>{use || cur?.name || active}</b>
        <Code c={active} />
        <span className="caret" aria-hidden="true">▾</span>
      </button>
      <Popover anchor={btn} open={open} onClose={() => setOpen(false)} label="Work origin" className="wopop" align="end" arrow>
        <div className="wo-list" role="group" aria-label="Work origins">
          {shown.map((r) => {
            const u = originUse(r);
            return (
              <button
                key={r.wcs}
                className={`wo-item ${r.wcs === active ? "on" : ""} ${!r.set && !r.uses.length ? "unset" : ""}`}
                aria-pressed={r.wcs === active}
                disabled={off !== undefined && r.wcs !== active}
                title={off && r.wcs !== active ? off : r.wcs === active ? `${r.name} is active` : `Use ${r.name} (${r.wcs})`}
                onClick={() => {
                  if (r.wcs !== active) send({ type: "command", line: r.wcs });
                  send({ type: "command", line: "$G" });
                  setOpen(false);
                }}
              >
                <i className="dot" aria-hidden="true" />
                <span className="wo-name">
                  <b>{r.name}</b>
                  {u && <span> · {u}</span>}
                </span>
                <span className="wo-vals mono">{originValues(r)}</span>
                <small className="wo-detail">
                  <Code c={r.wcs} /> {originDetail(r) ?? ""}
                </small>
              </button>
            );
          })}
        </div>
        {hidden > 0 && (
          <button className="link wo-more" onClick={() => setMore(true)}>
            Show {hidden} more (G59.1 to G59.3)
          </button>
        )}
      </Popover>
    </>
  );
}

const isWcs = (n: string): n is WcsName => /^G5[4-9](\.[1-3])?$/.test(n);

function changeText(c: OffsetChange): string {
  const d = c.diffs.map((x) => `${offsetTargetName(x.target)} (${x.target}) ${x.before?.toFixed(3) ?? "?"} → ${x.after?.toFixed(3) ?? "?"}`).join(", ");
  const what = c.cause.kind === "command" ? codeInfo(c.cause.line)?.name : undefined;
  const by =
    c.cause.kind === "command"
      ? `by ${what ? `${what.toLowerCase()} (${c.cause.line})` : c.cause.line}, from ${c.cause.source}`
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
            {fmt3(ex.machine)} <span className="t">machine</span> − ({fmt3(ex.wcs.value)}) <span className="t">{isWcs(ex.wcs.name) ? workOriginName(ex.wcs.name) : ex.wcs.name}</span>
            <Code c={ex.wcs.name} />
            {axis === "z" && (
              <>
                {" "}− {fmt3(ex.tlo)} <span className="t">tool length</span>
                <Code c="TLO" />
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
              derived from the status report{dumpKnown ? " and the last offsets read ($#)" : " (work origin = machine − work − tool length)"}.
            </div>
          )}
        </>
      ) : (
        <div className="chg">No position data yet.</div>
      )}
    </div>
  );
}

type ZeroAxes = "x" | "y" | "z" | "a" | "xy";

/** Why the zero buttons are off right now, or undefined. */
function useZeroBlock(): string | undefined {
  const motion = useMotionBlock();
  const state = useStore((s) => s.status?.state);
  if (motion) return motion;
  if (state !== "Idle") return `Only while the machine is idle (it is ${state ? state.toLowerCase() : "not reporting"})`;
  return undefined;
}

/**
 * Set a work origin's axis (or X and Y) to 0 at the current position (G10 L20 P0), then read the
 * offsets back. While a Part run is open it sets the current step's setup's origin (selecting it
 * first if another is active), otherwise the active one. Two presses: the first arms it for 3 s and
 * names the origin ("G54 Z0?"), the second sets it. The change shows in the Journal, with Undo.
 */
function ZeroButton({ axes, armed, onArm, block, target, className }: { axes: ZeroAxes; armed: boolean; onArm: (a: ZeroAxes | undefined) => void; block: string | undefined; target: RunOrigin | undefined; className?: string }) {
  const active = useStore((s) => s.activeWcs) ?? "G54";
  const wcs = target?.wcs ?? (isWcs(active) ? active : "G54");
  const name = workOriginName(wcs);
  const switching = wcs !== active;
  const letters = axes === "xy" ? (["x", "y"] as const) : ([axes] as const);
  const words = letters.map((l) => l.toUpperCase()).join(" and ");
  const zeroes = letters.map((l) => `${l.toUpperCase()}0`).join(" ");
  const why = target ? ` (the zero for ${target.setupName}, this step's setup)` : "";
  return (
    <button
      className={`small zero-btn ${armed ? "primary armed" : ""} ${className ?? ""}`}
      disabled={block !== undefined}
      aria-label={armed ? `Confirm: set ${name} (${wcs}) ${words} to 0 here` : `Zero ${words}: set ${name} (${wcs}) ${words} to 0 here`}
      title={
        block ??
        (armed
          ? `Press again to make this spot ${words} 0 of ${name} (${wcs})${why}.${switching ? ` Switches to ${wcs} first (${active} is active).` : ""} Nothing moves.`
          : `Make this spot ${words} 0 of ${name} (${wcs})${why}. Press twice: once to arm, once to set. Nothing moves; Undo is in the Journal.${letters.includes("z" as never) ? " Z is set with the tool in the spindle now (the Z1 also re-bases its tool length offset)." : ""}`)
      }
      onClick={() => {
        if (!armed) return onArm(axes);
        onArm(undefined);
        if (axes === "a") {
          if (switching) send({ type: "command", line: wcs });
          send({ type: "command", line: "G10 L20 P0 A0" });
          send({ type: "command", line: "$#" });
        } else zeroOrigin(wcs, letters as readonly ("x" | "y" | "z")[], active);
      }}
    >
      {armed ? `${wcs} ${zeroes}?` : axes === "xy" ? "Zero X and Y" : "Zero"}
    </button>
  );
}

/** The run's step needs another origin than the active one: say so where Will zeroes and reads positions. */
function OriginMismatch({ target }: { target: RunOrigin }) {
  const active = useStore((s) => s.activeWcs);
  const block = useCommandBlock();
  if (active === undefined || active === target.wcs) return null;
  const activeName = isWcs(active) ? workOriginName(active) : active;
  return (
    <div className="wo-mismatch" role="status">
      <span>
        This step's setup, <b>{target.setupName}</b>, uses <b>{target.name}</b> <Code c={target.wcs} />. {activeName} <Code c={active} /> is active.
      </span>
      <button className="small" disabled={block !== undefined} title={block ?? `Make ${target.name} (${target.wcs}) the active origin. Nothing moves.`} onClick={() => { send({ type: "command", line: target.wcs }); send({ type: "command", line: "$G" }); }}>
        Use {target.wcs}
      </button>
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
  const zeroBlock = useZeroBlock();
  const target = useRunOrigin();
  const [armed, setArmed] = useState<ZeroAxes | undefined>(undefined);
  useEffect(() => {
    if (!armed) return;
    const t = setTimeout(() => setArmed(undefined), 3000);
    return () => clearTimeout(t);
  }, [armed]);
  useEffect(() => {
    if (zeroBlock) setArmed(undefined);
  }, [zeroBlock]);
  const toggle = (a: ReadoutAxis) => {
    if (open === a) return setOpen(undefined);
    setOpen(a);
    if (link === "open") send({ type: "explainReadout", axis: a });
  };
  return (
    <div className={`dro-sec ${live.level !== "live" ? "stale" : ""}`}>
      <div className="sec-h">
        <span className="lbl nowrap" title="Big number: work position (from the active work origin). Small number: machine position.">Work · machine</span>
        <WorkOriginPicker />
      </div>
      {target && <OriginMismatch target={target} />}
      <div className="dro">
        {axes.map((a) => (
          <div key={a} className="dro-row">
            <span className="ax" title={a === "a" ? "A axis (rotary), degrees" : `${a.toUpperCase()} axis, mm`}>{a.toUpperCase()}</span>
            <button className={`w ${open === a ? "sel" : ""}`} onClick={() => toggle(a)} aria-expanded={open === a} title={`Work ${a.toUpperCase()} position. Click to see how it is worked out (machine position, work origin, tool length).`} aria-label={`${a.toUpperCase()} work ${fmt3(status?.wpos[a])}. Explain`}>
              {fmt3(status?.wpos[a])}
            </button>
            <span className="m" title="Machine position">{fmt3(status?.mpos[a])}</span>
            <ZeroButton axes={a} armed={armed === a} onArm={setArmed} block={zeroBlock} target={target} />
          </div>
        ))}
      </div>
      <div className="dro-zero-all">
        <ZeroButton axes="xy" armed={armed === "xy"} onArm={setArmed} block={zeroBlock} target={target} />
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
