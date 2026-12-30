import type { MouseEvent, TouchEvent } from "react";

/**
 * Button handlers for a button next to a text field on a phone. A plain tap first takes the focus
 * out of the field, the keyboard closes, the layout drops, and the button is no longer under the
 * finger, so that tap does nothing. These act on the touch itself and leave the focus where it is.
 */
export function tapKeepingKeyboard(run: () => void): { onMouseDown(e: MouseEvent): void; onTouchEnd(e: TouchEvent<HTMLButtonElement>): void; onClick(): void } {
  return {
    onMouseDown: (e) => e.preventDefault(),
    onTouchEnd: (e) => {
      const t = e.changedTouches[0];
      const r = e.currentTarget.getBoundingClientRect();
      // React sends touches to a disabled button too, unlike clicks
      if (!t || !e.cancelable || e.currentTarget.disabled) return;
      e.preventDefault(); // no click after it, so it runs once
      // slid off the button: changed their mind
      if (t.clientX >= r.left - 8 && t.clientX <= r.right + 8 && t.clientY >= r.top - 8 && t.clientY <= r.bottom + 8) run();
    },
    onClick: run,
  };
}
