import { useState, type ReactNode } from "react";

export function Collapsible(props: { title: string; defaultOpen?: boolean; actions?: ReactNode; children: ReactNode }) {
  const [open, setOpen] = useState(props.defaultOpen ?? false);
  return (
    <section className="panel">
      <header className="panel-head">
        <button className="link" onClick={() => setOpen(!open)} aria-expanded={open}>
          {open ? "▾" : "▸"} {props.title}
        </button>
        {open && props.actions}
      </header>
      {open && <div className="panel-body">{props.children}</div>}
    </section>
  );
}
