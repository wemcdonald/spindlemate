import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from "react";
import type { JogAxis } from "@mc/protocol";
import { useRotaryOn } from "../../bed/useBedScene.ts";
import { useMotionBlock } from "../../live.ts";
import { send } from "../../ws.ts";

const STEPS = [0.01, 0.1, 1, 10] as const;
/** A (rotary) step per press, degrees */
const A_STEPS = [1, 5, 15, 90] as const;
let lastAStep: number = 5;
const FEEDS = [100, 500, 1000, 2000] as const;
type Mode = number | "cont";
interface Held {
  axis: JogAxis;
  dir: 1 | -1;
}

/** Remember step/feed across remounts (phone sheet, focus changes). */
let lastMode: Mode = 1;
let lastFeed = 1000;

function keyAction(e: KeyboardEvent): Held | undefined {
  switch (e.key) {
    case "ArrowUp":
      return { axis: "y", dir: 1 };
    case "ArrowDown":
      return { axis: "y", dir: -1 };
    case "ArrowRight":
      return { axis: "x", dir: 1 };
    case "ArrowLeft":
      return { axis: "x", dir: -1 };
    case "PageUp":
      return { axis: "z", dir: 1 };
    case "PageDown":
      return { axis: "z", dir: -1 };
    default:
      return undefined;
  }
}

/**
 * Jog cross (XY) + Z column + step/feed segments. Steps send `jogStep`; Continuous holds a
 * `jogStart` with heartbeats until release. Keyboard works while the pad has focus.
 */
export function Jog({ compact }: { compact?: boolean }) {
  const [mode, setModeState] = useState<Mode>(lastMode);
  const [feed, setFeedState] = useState<number>(lastFeed);
  const [aStep, setAStepState] = useState<number>(lastAStep);
  const setAStep = (v: number) => {
    lastAStep = v;
    setAStepState(v);
  };
  const rotary = useRotaryOn();
  const setMode = (m: Mode) => {
    lastMode = m;
    setModeState(m);
  };
  const setFeed = (f: number) => {
    lastFeed = f;
    setFeedState(f);
  };
  const held = useRef<Held | undefined>(undefined);
  const hb = useRef<ReturnType<typeof setInterval> | undefined>(undefined);
  const block = useMotionBlock();
  const disabled = block !== undefined;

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
        send({ type: "jogStep", axis, distance: dir * (axis === "a" ? aStep : mode), feed });
      }
    },
    [disabled, mode, feed, aStep],
  );

  useEffect(() => stop, [stop]);
  useEffect(() => {
    if (disabled) stop();
  }, [disabled, stop]);
  useEffect(() => {
    stop();
  }, [mode, stop]);

  const btn = (label: string, axis: JogAxis, dir: 1 | -1, cls: string) => (
    <button
      className={cls}
      disabled={disabled}
      title={block ?? (mode === "cont" ? `Hold to move ${label} continuously; release to stop` : axis === "a" ? `Turn the rotary ${aStep}° (${label})` : `Move ${label} by ${mode} mm`)}
      aria-label={`Jog ${label}`}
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

  return (
    <div
      className={`jogpad ${compact ? "compact" : ""} ${disabled ? "disabled" : ""}`}
      tabIndex={0}
      role="group"
      aria-label="Jog pad. Arrow keys jog X and Y, Page Up and Page Down jog Z."
      onBlur={stop}
      onKeyDown={(e) => {
        const a = keyAction(e);
        if (!a) return;
        e.preventDefault();
        if (e.repeat && mode !== "cont") return;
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
      <div className="jog">
        <div className="cross">
          {btn("Y+", "y", 1, "yp")}
          {btn("Y−", "y", -1, "ym")}
          {btn("X−", "x", -1, "xm")}
          {btn("X+", "x", 1, "xp")}
          <div className="c" aria-hidden="true">XY</div>
        </div>
        <div className="zcol">
          {btn("Z+", "z", 1, "")}
          <div className="zl" aria-hidden="true">Z</div>
          {btn("Z−", "z", -1, "")}
        </div>
      </div>
      {rotary.on && (
        <div className="arow" role="group" aria-label="A axis (rotary)">
          {btn("A−", "a", -1, "am")}
          <span className="al" title={`4th axis: ${rotary.reason}`}>A</span>
          {btn("A+", "a", 1, "ap")}
          <div className="seg aseg" role="group" aria-label="A step (degrees)">
            {A_STEPS.map((v) => (
              <button key={v} className={mode !== "cont" && aStep === v ? "on" : ""} aria-pressed={mode !== "cont" && aStep === v} disabled={mode === "cont"} onClick={() => setAStep(v)} title={mode === "cont" ? "Cont is on: A turns while the button is held" : `Each press turns the rotary ${v}°`}>
                {v}°
              </button>
            ))}
          </div>
        </div>
      )}
      <div className="seg" role="group" aria-label="Step size (mm)">
        <span className="seg-l" title="Distance per press">Step mm</span>
        {STEPS.map((s) => (
          <button key={s} className={mode === s ? "on" : ""} aria-pressed={mode === s} onClick={() => setMode(s)} title={`Each press moves ${s} mm`}>
            {s}
          </button>
        ))}
        <button className={mode === "cont" ? "on" : ""} aria-pressed={mode === "cont"} onClick={() => setMode("cont")} title="Continuous: moves while the button is held. The Z1 has no native continuous jog, so this streams short steps; it can coast a few mm after release at high feed.">
          Cont
        </button>
      </div>
      <div className="seg feed-seg" role="group" aria-label="Jog feed (mm/min)">
        <span className="seg-l" title="Jog speed">Feed mm/min</span>
        {FEEDS.map((f) => (
          <button key={f} className={feed === f ? "on" : ""} aria-pressed={feed === f} onClick={() => setFeed(f)} title={`Jog at ${f} mm/min (${(f / 60).toFixed(f < 600 ? 1 : 0)} mm/s)`}>
            {f}
          </button>
        ))}
      </div>
      {block ? (
        <div className="hint warn-t">Motion disabled: {block}</div>
      ) : (
        !compact && (
          <div className="hint">
            <kbd>←</kbd>
            <kbd>→</kbd>
            <kbd>↑</kbd>
            <kbd>↓</kbd> XY · <kbd>PgUp</kbd>
            <kbd>PgDn</kbd> Z · <kbd>Esc</kbd> feed hold · {feed} mm/min
          </div>
        )
      )}
    </div>
  );
}
