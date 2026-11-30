import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from "react";
import type { JogAxis } from "@mc/protocol";
import { useStore } from "../store.ts";
import { send } from "../ws.ts";
import { RO_TIP } from "../util.ts";
import { PLAN_RUNNING_TIP } from "../gate.ts";
import { usePlanRunning } from "../plans.ts";

const STEPS = [0.01, 0.1, 1, 10] as const;
const FEEDS = [100, 500, 1000, 2000] as const;
type Mode = number | "cont";

interface Held { axis: JogAxis; dir: 1 | -1 }

export function JogPad() {
  const { readOnly, link } = useStore();
  const [mode, setMode] = useState<Mode>(1);
  const [feed, setFeed] = useState<number>(1000);
  const held = useRef<Held | undefined>(undefined);
  const hb = useRef<ReturnType<typeof setInterval> | undefined>(undefined);
  const planRunning = usePlanRunning();
  const disabled = readOnly || link !== "open" || planRunning;
  const tip = readOnly ? RO_TIP : planRunning ? PLAN_RUNNING_TIP : undefined;

  const stop = useCallback(() => {
    if (!held.current) return;
    held.current = undefined;
    if (hb.current) clearInterval(hb.current);
    hb.current = undefined;
    send({ type: "jogStop" });
  }, []);

  const start = useCallback(
    (axis: JogAxis, dir: 1 | -1) => {
      if (disabled) return;
      if (mode === "cont") {
        if (held.current) return;
        held.current = { axis, dir };
        send({ type: "jogStart", axis, direction: dir, feed });
        hb.current = setInterval(() => send({ type: "heartbeat" }), 200);
      } else {
        send({ type: "jogStep", axis, distance: dir * mode, feed });
      }
    },
    [disabled, mode, feed],
  );

  // Stop on unmount / when controls become unavailable / mode changes.
  useEffect(() => stop, [stop]);
  useEffect(() => {
    if (disabled) stop();
  }, [disabled, stop]);
  useEffect(() => {
    stop();
  }, [mode, stop]);

  const btn = (label: string, axis: JogAxis, dir: 1 | -1, cls = "") => (
    <button
      className={`jog ${cls}`}
      disabled={disabled}
      title={tip}
      onPointerDown={(e) => {
        e.currentTarget.setPointerCapture?.(e.pointerId);
        start(axis, dir);
      }}
      onPointerUp={stop}
      onPointerLeave={stop}
      onPointerCancel={stop}
    >
      {label}
    </button>
  );

  const keyAction = (e: KeyboardEvent): Held | undefined => {
    switch (e.key) {
      case "ArrowUp": return { axis: "y", dir: 1 };
      case "ArrowDown": return { axis: "y", dir: -1 };
      case "ArrowRight": return { axis: "x", dir: 1 };
      case "ArrowLeft": return { axis: "x", dir: -1 };
      case "PageUp": return { axis: "z", dir: 1 };
      case "PageDown": return { axis: "z", dir: -1 };
      default: return undefined;
    }
  };

  return (
    <section className="panel">
      <header className="panel-head"><span>Jog</span></header>
      <div
        className="panel-body jogpad"
        tabIndex={0}
        onBlur={stop}
        onKeyDown={(e) => {
          const a = keyAction(e);
          if (!a) return;
          e.preventDefault();
          if (e.repeat) return;
          start(a.axis, a.dir);
        }}
        onKeyUp={(e) => {
          if (keyAction(e)) {
            e.preventDefault();
            stop();
          }
        }}
      >
        <div className="jog-grid">
          <span />{btn("Y+", "y", 1)}<span />{btn("Z+", "z", 1, "z")}
          {btn("X−", "x", -1)}<span className="dim center">XY</span>{btn("X+", "x", 1)}<span className="dim center">Z</span>
          <span />{btn("Y−", "y", -1)}<span />{btn("Z−", "z", -1, "z")}
          {btn("A−", "a", -1, "a")}<span className="dim center">A</span>{btn("A+", "a", 1, "a")}<span />
        </div>
        <div className="seg" role="group" aria-label="Step size">
          {STEPS.map((s) => (
            <button key={s} className={mode === s ? "active" : ""} onClick={() => setMode(s)}>{s}</button>
          ))}
          <button className={mode === "cont" ? "active" : ""} onClick={() => setMode("cont")}>Continuous</button>
        </div>
        <div className="seg" role="group" aria-label="Feed">
          {FEEDS.map((f) => (
            <button key={f} className={feed === f ? "active" : ""} onClick={() => setFeed(f)}>{f}</button>
          ))}
          <span className="dim">mm/min</span>
        </div>
        <div className="dim small">Focus this pad: arrows = XY, PageUp/PageDown = Z</div>
      </div>
    </section>
  );
}
