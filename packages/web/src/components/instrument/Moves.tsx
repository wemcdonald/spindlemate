import { useRef, useState } from "react";
import { DEFAULT_SAFETY_CONFIG, GO_TARGETS, clampJog, goToBlock, goToLines, goToWorkTarget, outsideTravel, parseAmount, workToMachineXY, type GoTarget, type JogAxis } from "@mc/protocol";
import { useJogA, useRotaryOn } from "../../bed/useBedScene.ts";
import { isJobActive } from "../../gate.ts";
import { useMotionBlock } from "../../live.ts";
import { useStore } from "../../store.ts";
import { fmt3 } from "../../util.ts";
import { send } from "../../ws.ts";
import { Popover } from "../shell/Popover.tsx";

/** Feed for "Move by" (mm/min; degrees/min for A): the jog pad's middle speed. */
const MOVE_FEED = 1000;

function useMoveReady(): string | undefined {
  const motion = useMotionBlock();
  const st = useStore((s) => s.status);
  const homed = useStore((s) => s.homed);
  const job = useStore((s) => s.job);
  return motion ?? goToBlock({ state: st?.state, homed, jobActive: isJobActive(job.phase) });
}

/**
 * "Go to" in the Jog header and the menu it opens: Studio's quick moves (raise Z, work home, park,
 * the anchors) and a work X/Y. Every one raises Z to the top first.
 */
export function GoToButton() {
  const [open, setOpen] = useState(false);
  const btn = useRef<HTMLButtonElement>(null);
  return (
    <>
      <button ref={btn} className="small ghost goto-btn" aria-haspopup="dialog" aria-expanded={open} title="Raise Z and go to the work origin, park, an anchor, or an X/Y" onClick={() => setOpen(!open)}>
        Go to <span className="caret" aria-hidden="true">▾</span>
      </button>
      <Popover anchor={btn} open={open} onClose={() => setOpen(false)} label="Go to" className="gopop" align="end" arrow>
        <GoToPanel onDone={() => setOpen(false)} />
      </Popover>
    </>
  );
}

function GoToPanel({ onDone }: { onDone: () => void }) {
  const block = useMoveReady();
  const rotary = useRotaryOn();
  const st = useStore((s) => s.status);
  const safety = useStore((s) => s.settings?.safety);
  const clearanceZ = safety?.clearanceZ ?? DEFAULT_SAFETY_CONFIG.clearanceZ;
  const travel = safety?.travel ?? DEFAULT_SAFETY_CONFIG.travel;
  const [x, setX] = useState("");
  const [y, setY] = useState("");
  const go = (target: GoTarget, xy?: { x: number; y: number }) => {
    send({ type: "goTo", target, x: xy?.x, y: xy?.y });
    onDone();
  };
  const num = (s: string): number | undefined => {
    const t = s.trim().replace(/^−/, "-");
    if (t === "") return undefined;
    const v = Number(t);
    return Number.isFinite(v) ? v : undefined;
  };
  const tx = num(x);
  const ty = num(y);
  const at = tx !== undefined && ty !== undefined ? workToMachineXY(tx, ty, st?.mpos, st?.wpos) : undefined;
  const xyBlock = tx === undefined || ty === undefined ? "Type an X and a Y (work coordinates, mm)" : at ? outsideTravel(at, travel) : undefined;
  const code = (t: GoTarget): string => goToLines({ target: t, x: tx ?? 0, y: ty ?? 0 }, clearanceZ).join(" · ");
  // work home lands on the work origin: an unset origin (machine 0,0) is past the limits
  const homeAt = workToMachineXY(0, 0, st?.mpos, st?.wpos);
  const homeBlock = homeAt ? outsideTravel(homeAt, travel) : undefined;
  const itemBlock = (t: GoTarget): string | undefined => block ?? (goToWorkTarget({ target: t }) && t === "workHome" && homeBlock ? `${homeBlock}. Is the work origin set?` : undefined);
  return (
    <div className="tp go">
      <p className="go-note">Z goes up to the top first, then the machine moves.</p>
      {block && <p className="tp-block">{block}</p>}
      <div className="go-list" role="group" aria-label="Go to">
        {GO_TARGETS.map((t) => (
          <button key={t.target} className="go-item" disabled={itemBlock(t.target) !== undefined} title={itemBlock(t.target) ?? code(t.target)} onClick={() => go(t.target)}>
            <b>{t.label}</b>
            <small>
              {t.detail}
              {t.target === "workHome" && rotary.on ? ". Also turns A to 0." : ""}
              {t.target === "workHome" && homeBlock && !block ? <span className="warn-t"> Off the machine: is the work origin set?</span> : null}
            </small>
            <code>{code(t.target)}</code>
          </button>
        ))}
      </div>
      <div className="menu-sep" />
      <form
        className="go-xy"
        aria-label="Go to a work position"
        onSubmit={(e) => {
          e.preventDefault();
          if (block === undefined && xyBlock === undefined && tx !== undefined && ty !== undefined) go("workXY", { x: tx, y: ty });
        }}
      >
        <span className="lbl">Go to a work position</span>
        <div className="go-xy-row">
          <label>
            X <input inputMode="decimal" aria-label="Work X" placeholder={st ? fmt3(st.wpos.x) : "0"} value={x} onChange={(e) => setX(e.target.value)} />
          </label>
          <label>
            Y <input inputMode="decimal" aria-label="Work Y" placeholder={st ? fmt3(st.wpos.y) : "0"} value={y} onChange={(e) => setY(e.target.value)} />
          </label>
          <button type="submit" className="primary small" disabled={block !== undefined || xyBlock !== undefined} title={block ?? xyBlock ?? code("workXY")}>
            Go
          </button>
        </div>
        {tx !== undefined && ty !== undefined && xyBlock && <p className="tp-block">{xyBlock}</p>}
      </form>
    </div>
  );
}

const MOVE_AXES: readonly JogAxis[] = ["x", "y", "z", "a"];
let lastAxis: JogAxis = "x";

/** "Move by": one move of a typed amount on one axis (X +55). It doesn't change the jog step. */
export function MoveBy() {
  const block = useMotionBlock();
  const jogA = useJogA();
  const st = useStore((s) => s.status);
  const travel = useStore((s) => s.settings?.safety?.travel) ?? DEFAULT_SAFETY_CONFIG.travel;
  const [axis, setAxisState] = useState<JogAxis>(lastAxis);
  const [text, setText] = useState("");
  const setAxis = (a: JogAxis) => {
    lastAxis = a;
    setAxisState(a);
  };
  const shown = MOVE_AXES.filter((a) => a !== "a" || jogA.show);
  const ax = shown.includes(axis) ? axis : "x";
  const amount = parseAmount(text);
  const unit = ax === "a" ? "°" : "mm";
  const actual = amount === undefined ? undefined : clampJog(ax, amount, st?.mpos, travel);
  const from = st?.wpos[ax];
  const L = ax.toUpperCase();
  let note: string | undefined;
  let why: string | undefined = block;
  if (!why && text.trim() !== "" && amount === undefined) why = "Type a distance such as 55 or -12.5";
  if (!why && actual === 0) why = `${L} is at its travel limit in that direction`;
  if (amount !== undefined && actual !== undefined && actual !== 0) {
    const to = from !== undefined && !Number.isNaN(from) ? `${L} ${fmt3(from)} → ${fmt3(from + actual)}` : undefined;
    note = actual !== amount ? `Only ${fmt3(Math.abs(actual))} ${unit} to the travel limit, so it moves that far${to ? ` (${to})` : ""}` : to;
  }
  const shownNote = text.trim() !== "" && why && !block ? why : note;
  const submit = () => {
    if (why || amount === undefined || actual === undefined || actual === 0) return;
    send({ type: "jogStep", axis: ax, distance: actual, feed: MOVE_FEED });
    setText("");
  };
  return (
    <form
      className="moveby"
      aria-label="Move by an amount"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <div className="seg moveby-seg" role="group" aria-label="Axis and distance">
        <span className="seg-l" title="One move of a typed amount on one axis">Move by</span>
        {shown.map((a) => (
          <button type="button" key={a} className={ax === a ? "on" : ""} aria-pressed={ax === a} onClick={() => setAxis(a)}>
            {a.toUpperCase()}
          </button>
        ))}
        <label className="moveby-amt">
          <input inputMode="decimal" aria-label={`Distance to move ${L} (${unit})`} placeholder="+55" value={text} onChange={(e) => setText(e.target.value)} />
          <span aria-hidden="true">{unit}</span>
        </label>
      </div>
      <button type="submit" className="small" disabled={why !== undefined || amount === undefined} title={why ?? (actual !== undefined ? `$J ${L}${actual}` : undefined)}>
        Move {amount !== undefined && actual !== undefined && actual !== 0 ? `${L} ${actual > 0 ? "+" : "−"}${fmt3(Math.abs(actual))}` : ""}
      </button>
      {shownNote && <small className={`moveby-note ${shownNote === why ? "warn-t" : ""}`}>{shownNote}</small>}
    </form>
  );
}
