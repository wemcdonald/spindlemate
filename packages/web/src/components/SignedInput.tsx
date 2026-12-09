import type { InputHTMLAttributes } from "react";
import { flipSign } from "../util.ts";

type Props = Omit<InputHTMLAttributes<HTMLInputElement>, "value" | "onChange" | "inputMode"> & {
  value: string;
  onValue: (v: string) => void;
  /** Called with the flipped text instead of `onValue` (e.g. to commit at once). */
  onFlip?: (v: string) => void;
};

/**
 * A decimal input with a ± button. Phone decimal keypads (iOS) have no minus key, so the button
 * flips the sign. It shows only on touch screens (see `.sign-btn` in base.css) and keeps the
 * keyboard open.
 */
export function SignedInput({ value, onValue, onFlip, ...rest }: Props) {
  return (
    <span className="signed">
      <input {...rest} inputMode="decimal" value={value} onChange={(e) => onValue(e.target.value)} />
      <button
        type="button"
        className="sign-btn"
        tabIndex={-1}
        aria-label="Flip the sign (plus or minus)"
        title="Flip the sign"
        disabled={rest.disabled}
        onPointerDown={(e) => e.preventDefault()}
        onClick={() => (onFlip ?? onValue)(flipSign(value))}
      >
        ±
      </button>
    </span>
  );
}
