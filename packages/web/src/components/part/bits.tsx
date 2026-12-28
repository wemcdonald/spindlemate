import { SignedInput } from "../SignedInput.tsx";
import { useEffect, useState, type ReactNode } from "react";
import type { Op } from "@spindlemate/protocol";
import { actorInfo, isBenchOp, type ActorInfo } from "./actor.ts";
import { KIND_INFO } from "./stepModel.ts";

/** "You" / "Auto ✓3" / "Asks first" chip (M2). */
export function ActorChip({ op, streak, info }: { op: Op; streak?: number; info?: ActorInfo }) {
  const a = info ?? actorInfo(op, streak ?? 0);
  const bench = isBenchOp(op);
  return (
    <span className={`pv-actor ${bench ? "bench" : a.actor}`} title={bench ? "Off the machine: do it at the bench." : a.title}>
      {bench ? "Bench" : a.label}
    </span>
  );
}

export function KindChip({ op }: { op: Op }) {
  return <span className={`pv-kind k-${op.kind}`}>{KIND_INFO[op.kind].short}</span>;
}

export function SectionTitle({ children, aside }: { children: ReactNode; aside?: ReactNode }) {
  return (
    <div className="pv-sec-h">
      <span className="lbl">{children}</span>
      <span className="sp" />
      {aside}
    </div>
  );
}

/** Number field that keeps its text while typing; reports undefined when blank or not a number. */
export function NumIn({
  value,
  onChange,
  placeholder,
  label,
  title,
  className,
}: {
  value: number | undefined;
  onChange: (v: number | undefined) => void;
  placeholder?: string;
  label?: string;
  title?: string;
  className?: string;
}) {
  const [text, setText] = useState(value === undefined ? "" : String(value));
  // follow outside changes (revert, another kind) without fighting the person's typing
  useEffect(() => {
    const t = text.trim();
    const cur = t === "" ? undefined : Number(t);
    if (cur !== value && !(cur !== undefined && Number.isNaN(cur))) setText(value === undefined ? "" : String(value));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value]);
  const t = text.trim();
  const bad = t !== "" && !Number.isFinite(Number(t));
  return (
    <SignedInput
      className={`pv-in mono${className ? ` ${className}` : ""}`}
      aria-label={label}
      aria-invalid={bad || undefined}
      title={title}
      placeholder={placeholder}
      value={text}
      onValue={(v) => {
        setText(v);
        const s = v.trim();
        const n = s === "" ? undefined : Number(s);
        if (n === undefined || Number.isFinite(n)) onChange(n);
      }}
    />
  );
}

/** A number, or (for routine settings) an expression over earlier values, or a word like G55. */
export function NumOrExprIn({ value, onChange, label, placeholder, text }: { value: number | string | undefined; onChange: (v: number | string | undefined) => void; label: string; placeholder?: string; text?: boolean }) {
  const [s, setS] = useState(value === undefined ? "" : String(value));
  useEffect(() => {
    if (String(value ?? "") !== s.trim()) setS(value === undefined ? "" : String(value));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value]);
  return (
    <input
      className="pv-in mono"
      aria-label={label}
      placeholder={placeholder}
      value={s}
      onChange={(e) => {
        setS(e.target.value);
        const v = e.target.value.trim();
        if (v === "") onChange(undefined);
        else if (!text && Number.isFinite(Number(v))) onChange(Number(v));
        else onChange(v);
      }}
    />
  );
}

/** Problems from the last save, next to the thing they're about. */
export function ProblemList({ items }: { items: string[] | undefined }) {
  if (!items || items.length === 0) return null;
  return (
    <ul className="pv-problems" role="alert">
      {items.map((m, i) => (
        <li key={i}>{m}</li>
      ))}
    </ul>
  );
}

export function sizeStr(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}
