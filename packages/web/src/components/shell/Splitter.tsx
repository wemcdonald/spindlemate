import { useRef, type KeyboardEvent, type PointerEvent } from "react";

/**
 * Drag handle between regions. Pointer: drag (captured). Keyboard: arrows move by `step`
 * (Shift = ×4); Home resets. `onDrag` gets the pointer position; the parent turns it into a size.
 */
export function Splitter(props: {
  orientation: "vertical" | "horizontal";
  label: string;
  /** current value + bounds for aria */
  value: number;
  min: number;
  max: number;
  onDrag: (clientX: number, clientY: number) => void;
  /** keyboard nudge: +1 / -1 direction × multiplier */
  onNudge: (delta: number) => void;
  onReset: () => void;
}) {
  const dragging = useRef(false);
  const down = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    dragging.current = true;
    document.body.classList.add(props.orientation === "vertical" ? "resizing-x" : "resizing-y");
  };
  const move = (e: PointerEvent<HTMLDivElement>) => {
    if (dragging.current) props.onDrag(e.clientX, e.clientY);
  };
  const up = (e: PointerEvent<HTMLDivElement>) => {
    dragging.current = false;
    document.body.classList.remove("resizing-x", "resizing-y");
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
  };
  const key = (e: KeyboardEvent<HTMLDivElement>) => {
    const mul = e.shiftKey ? 4 : 1;
    const vertical = props.orientation === "vertical";
    if ((vertical && e.key === "ArrowLeft") || (!vertical && e.key === "ArrowUp")) props.onNudge(-mul);
    else if ((vertical && e.key === "ArrowRight") || (!vertical && e.key === "ArrowDown")) props.onNudge(mul);
    else if (e.key === "Home") props.onReset();
    else return;
    e.preventDefault();
  };
  return (
    <div
      className={`split split-${props.orientation === "vertical" ? "v" : "h"}`}
      role="separator"
      tabIndex={0}
      aria-orientation={props.orientation}
      aria-label={props.label}
      aria-valuenow={Math.round(props.value)}
      aria-valuemin={Math.round(props.min)}
      aria-valuemax={Math.round(props.max)}
      title={`${props.label}: drag, or focus and use the arrow keys (Home resets)`}
      onPointerDown={down}
      onPointerMove={move}
      onPointerUp={up}
      onPointerCancel={up}
      onDoubleClick={props.onReset}
      onKeyDown={key}
    />
  );
}
