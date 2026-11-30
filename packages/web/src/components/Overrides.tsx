import { useEffect, useState } from "react";
import { useStore } from "../store.ts";
import { send } from "../ws.ts";
import { RO_TIP } from "../util.ts";

function Slider(props: { label: string; kind: "feed" | "spindle"; current: number | undefined; disabled: boolean; tip: string | undefined }) {
  const [draft, setDraft] = useState<number | undefined>();
  // drop the local value once the machine reports a new one, or after a grace period
  useEffect(() => setDraft(undefined), [props.current]);
  useEffect(() => {
    if (draft === undefined) return;
    const t = setTimeout(() => setDraft(undefined), 3000);
    return () => clearTimeout(t);
  }, [draft]);
  const value = draft ?? props.current ?? 100;
  const commit = (v: number) => send({ type: "override", kind: props.kind, percent: v });
  return (
    <div className="ovr">
      <span className="dim">{props.label}</span>
      <input
        type="range"
        min={10}
        max={200}
        step={5}
        value={value}
        disabled={props.disabled}
        title={props.tip}
        onChange={(e) => setDraft(Number(e.target.value))}
        onPointerUp={(e) => commit(Number((e.target as HTMLInputElement).value))}
        onKeyUp={(e) => commit(Number((e.target as HTMLInputElement).value))}
      />
      <strong className="ovr-val">{value}%</strong>
      <button disabled={props.disabled} title={props.tip} onClick={() => { setDraft(100); commit(100); }}>100%</button>
    </div>
  );
}

export function Overrides() {
  const { status, readOnly, link, connection } = useStore();
  const off = readOnly || link !== "open" || connection !== "connected";
  const tip = readOnly ? RO_TIP : undefined;
  return (
    <section className="panel">
      <header className="panel-head"><span>Overrides</span></header>
      <div className="panel-body">
        <Slider label="Feed" kind="feed" current={status?.feed?.overridePct} disabled={off} tip={tip} />
        <Slider label="Spindle" kind="spindle" current={status?.spindle?.overridePct} disabled={off} tip={tip} />
      </div>
    </section>
  );
}
