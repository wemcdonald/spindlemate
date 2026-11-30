import { useEffect, useRef, useState } from "react";
import { useStore } from "../store.ts";
import { send } from "../ws.ts";
import { RO_TIP } from "../util.ts";
import { PLAN_RUNNING_TIP } from "../gate.ts";
import { usePlanRunning } from "../plans.ts";

const KEY = "z1.console.history";

function loadHistory(): string[] {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string").slice(-100) : [];
  } catch {
    return [];
  }
}
function saveHistory(h: string[]): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(h.slice(-100)));
  } catch {
    /* ignore */
  }
}

export function Console() {
  const lines = useStore((s) => s.console);
  const readOnly = useStore((s) => s.readOnly);
  const link = useStore((s) => s.link);
  const planRunning = usePlanRunning();
  const [text, setText] = useState("");
  const history = useRef<string[]>(loadHistory());
  const idx = useRef(history.current.length);
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = box.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [lines]);

  const submit = () => {
    const line = text.trim();
    if (!line) return;
    send({ type: "command", line });
    if (history.current[history.current.length - 1] !== line) history.current.push(line);
    history.current = history.current.slice(-100);
    saveHistory(history.current);
    idx.current = history.current.length;
    setText("");
  };

  return (
    <section className="panel console">
      <header className="panel-head"><span>Console</span></header>
      <div className="console-log" ref={box}>
        {lines.map((l, i) => (
          <div key={i} className={`cl cl-${l.dir}`}>
            <span className="dim">{new Date(l.ts).toLocaleTimeString()}</span>{" "}
            {l.dir === "out" ? "> " : ""}
            {l.text}
            {l.dir === "out" && l.source && l.source !== "ui" ? <span className="dim"> [{l.source}]</span> : null}
          </div>
        ))}
      </div>
      <div className="console-in">
        <input
          value={text}
          disabled={link !== "open" || planRunning}
          placeholder={readOnly ? "Read-only: only status commands (version, ls, diagnose...) are allowed" : "G-code or shell command"}
          title={readOnly ? RO_TIP : planRunning ? PLAN_RUNNING_TIP : undefined}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") submit();
            else if (e.key === "ArrowUp") {
              e.preventDefault();
              if (idx.current > 0) {
                idx.current--;
                setText(history.current[idx.current] ?? "");
              }
            } else if (e.key === "ArrowDown") {
              e.preventDefault();
              if (idx.current < history.current.length - 1) {
                idx.current++;
                setText(history.current[idx.current] ?? "");
              } else {
                idx.current = history.current.length;
                setText("");
              }
            }
          }}
        />
        <button disabled={link !== "open" || planRunning} title={planRunning ? PLAN_RUNNING_TIP : undefined} onClick={submit}>Send</button>
      </div>
    </section>
  );
}
