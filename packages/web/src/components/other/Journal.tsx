import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ConsoleLine, EventsPage, OffsetChange } from "@spindlemate/protocol";
import { api, errorMessage } from "../../api.ts";
import { PLAN_RUNNING_TIP } from "../../gate.ts";
import { usePlanRunning } from "../../plans.ts";
import { useStore } from "../../store.ts";
import { openTab, useUi } from "../../ui.ts";
import { RO_TIP } from "../../util.ts";
import { send } from "../../ws.ts";

/**
 * One timeline (P13): server events (/api/events) + live console lines + offset changes, newest
 * first. Console is the same timeline filtered to commands/replies, with the MDI input line.
 */

export type Kind = "cmd" | "reply" | "probe" | "offset" | "alarm" | "plan" | "ai" | "info";
const KINDS: readonly Kind[] = ["cmd", "reply", "probe", "offset", "alarm", "plan", "ai", "info"];
const KIND_LABEL: Record<Kind, string> = { cmd: "Commands", reply: "Replies", probe: "Probes", offset: "Offsets", alarm: "Alarms", plan: "Plans", ai: "AI", info: "Other" };

interface Entry {
  key: string;
  ts: number;
  kind: Kind;
  label: string;
  text: string;
  code: string | undefined;
  /** who: ui / copilot / mcp / server / machine */
  source: string | undefined;
  warn: boolean;
  change: OffsetChange | undefined;
}

type Ev = EventsPage["events"][number];

function str(v: unknown): string {
  return typeof v === "string" ? v : v === undefined ? "" : JSON.stringify(v);
}

function fromEvent(e: Ev): Entry {
  const p = (typeof e.payload === "object" && e.payload !== null ? e.payload : {}) as Record<string, unknown>;
  const base = { key: `e${e.id}`, ts: e.ts, source: e.source, warn: false, change: undefined, code: undefined as string | undefined };
  const ai = e.source === "copilot" || e.source === "mcp";
  if (e.type === "command") return { ...base, kind: ai ? "ai" : "cmd", label: `Command · ${e.source}`, text: "", code: str(p["line"]) };
  if (e.type === "alarm") return { ...base, kind: "alarm", label: "Alarm", text: `code ${str(p["code"])} in ${str(p["state"])}`, warn: true };
  if (e.type === "capture") return { ...base, kind: "probe", label: "Capture", text: `${str(p["name"])} = ${str(p["value"])}` };
  if (e.type.startsWith("plan.")) {
    const what = e.type.slice(5).replace(".", " ");
    const title = str(p["title"]);
    const step = typeof p["step"] === "number" ? ` step ${p["step"] + 1}` : "";
    const gcode = Array.isArray(p["gcode"]) ? (p["gcode"] as unknown[]).map(str).join(" · ") : undefined;
    return { ...base, kind: "plan", label: `Plan ${what}`, text: `${title || str(p["id"]).slice(0, 8)}${step}${p["message"] ? ` · ${str(p["message"])}` : ""}`, code: gcode, warn: what === "failed" || what === "paused" };
  }
  if (e.type === "notify") return { ...base, kind: "info", label: `Notice · ${str(p["level"])}`, text: `${str(p["title"])}${p["body"] ? ` · ${str(p["body"])}` : ""}`, warn: p["level"] === "error" || p["level"] === "warning" };
  if (e.type === "connection") return { ...base, kind: "info", label: "Connection", text: str(p["state"]) };
  if (e.type.startsWith("copilot") || e.type.startsWith("mcp")) return { ...base, kind: "ai", label: e.type, text: JSON.stringify(e.payload).slice(0, 200) };
  return { ...base, kind: "info", label: e.type, text: JSON.stringify(e.payload).slice(0, 200) };
}

function fromConsole(l: ConsoleLine, i: number): Entry {
  const base = { key: `c${l.ts}-${i}`, ts: l.ts, source: l.source, warn: false, change: undefined };
  if (l.dir === "out") {
    const ai = l.source === "copilot" || l.source === "mcp";
    return { ...base, kind: ai ? "ai" : "cmd", label: `Sent${l.source && l.source !== "ui" ? ` · ${l.source}` : ""}`, text: "", code: l.text };
  }
  if (l.dir === "in") {
    const probe = l.text.startsWith("[PRB:");
    return { ...base, kind: probe ? "probe" : "reply", label: probe ? "Probe" : "Reply", text: "", code: l.text };
  }
  return { ...base, kind: l.dir === "error" ? "alarm" : "info", label: l.dir === "error" ? "Error" : "Info", text: l.text, code: undefined, warn: l.dir === "error" };
}

function fromChange(c: OffsetChange): Entry {
  const unexplained = c.cause.kind === "unexplained";
  const by =
    c.cause.kind === "command" ? `by ${c.cause.line}` : c.cause.kind === "plan" ? `by plan step ${c.cause.step + 1}` : c.cause.kind === "op" ? `by op ${c.cause.opId}` : "with no command from us";
  return {
    key: `o${c.id}`,
    ts: c.ts,
    kind: "offset",
    label: unexplained ? "Offset change · unexplained" : "Offset change",
    text: `${c.diffs.map((d) => `${d.target} ${d.before?.toFixed(3) ?? "?"} → ${d.after?.toFixed(3) ?? "?"}`).join(", ")} ${by}`,
    code: undefined,
    source: undefined,
    warn: unexplained,
    change: c,
  };
}

const HISTORY_KEY = "z1.console.history";
function loadHistory(): string[] {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(HISTORY_KEY) ?? "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string").slice(-100) : [];
  } catch {
    return [];
  }
}
function saveHistory(h: string[]): void {
  try {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(h.slice(-100)));
  } catch {
    /* ignore */
  }
}

function Mdi() {
  const readOnly = useStore((s) => s.readOnly);
  const link = useStore((s) => s.link);
  const planRunning = usePlanRunning();
  const [text, setText] = useState("");
  const history = useRef<string[]>(loadHistory());
  const idx = useRef(history.current.length);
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
  const off = link !== "open" || planRunning;
  return (
    <div className="mdi">
      <span className="prompt" aria-hidden="true">›</span>
      <input
        value={text}
        disabled={off}
        aria-label="G-code or console command"
        placeholder={readOnly ? "Read-only: status commands only (version, ls, diagnose, $#…)" : "G-code or console command (↑ history)"}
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
      <button className="primary small" disabled={off || text.trim() === ""} title="Send to the machine (Enter)" onClick={submit}>Send</button>
    </div>
  );
}

function Row({ e }: { e: Entry }) {
  const link = useStore((s) => s.link);
  const c = e.change;
  const axisOf = (t: string): "x" | "y" | "z" | "a" => {
    const a = t.split(".").pop()?.toLowerCase();
    return a === "x" || a === "y" || a === "a" ? a : "z";
  };
  return (
    <div className={`ev k-${e.kind} ${e.warn ? "warn" : ""}`}>
      <span className="tm" title={new Date(e.ts).toLocaleString()}>{new Date(e.ts).toLocaleTimeString([], { hour12: false })}</span>
      <div className="ev-b">
        <span className="k">{e.label}</span>
        {e.text && <span className="tx"> {e.text}</span>}
        {e.code && <code>{e.code}</code>}
        {c && (
          <span className="ev-acts">
            {c.cause.kind === "unexplained" && (
              <button className="small" disabled={link !== "open"} title="Show how this offset change affects the position readout" onClick={() => send({ type: "explainReadout", axis: axisOf(c.diffs[0]?.target ?? "z") })}>
                Explain
              </button>
            )}
            {c.undoable && (
              <button className="small" disabled={link !== "open"} onClick={() => send({ type: "offsetUndo", changeId: c.id })} title="Restore the previous value (G10 L20 P0, then a readout check)">
                {c.cause.kind === "unexplained" ? "Restore" : "Undo"}
              </button>
            )}
          </span>
        )}
      </div>
    </div>
  );
}

/** First-run text: what the panel is for, and one thing to do. */
function JournalEmpty({ mode }: { mode: "journal" | "console" }) {
  if (mode === "console") {
    return (
      <div className="teach">
        <b>Nothing sent yet</b>
        <p>
          Lines you type below go straight to the machine, and its replies show here. Try <code>$#</code> to read the work offsets.
        </p>
        <button className="small" onClick={() => document.querySelector<HTMLInputElement>(".mdi input")?.focus()}>
          Type a command
        </button>
      </div>
    );
  }
  return (
    <div className="teach">
      <b>The journal is empty</b>
      <p>It records every command, file run, probe and offset change, with what caused it, so you can check or undo what happened.</p>
      <button className="small" onClick={() => openTab("console")}>
        Open the Console
      </button>
    </div>
  );
}

const PAGE = 200;

export function Journal({ mode }: { mode: "journal" | "console" }) {
  const consoleLines = useStore((s) => s.console);
  const changes = useStore((s) => s.offsetChanges);
  const plans = useStore((s) => s.plans);
  const q0 = useUi((s) => s.journalQuery);
  const [query, setQuery] = useState(q0);
  const [kinds, setKinds] = useState<Set<Kind>>(() => new Set(mode === "console" ? (["cmd", "reply", "probe", "ai", "alarm", "info"] as Kind[]) : KINDS));
  const [events, setEvents] = useState<Ev[]>([]);
  const [next, setNext] = useState<number | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [loading, setLoading] = useState(false);
  const seq = useRef(0);
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => setQuery(q0), [q0]);

  const load = useCallback(async (before: number | undefined) => {
    const mine = ++seq.current;
    setLoading(true);
    const q = new URLSearchParams({ limit: String(PAGE) });
    if (before !== undefined) q.set("before", String(before));
    try {
      const page = await api<EventsPage>("GET", `/api/events?${q}`);
      if (mine !== seq.current) return;
      setEvents((prev) => (before === undefined ? page.events : [...prev, ...page.events]));
      setNext(page.nextBefore);
      setError(undefined);
    } catch (e) {
      if (mine === seq.current) setError(errorMessage(e));
    } finally {
      if (mine === seq.current) setLoading(false);
    }
  }, []);

  // history from the server; refresh when plans change (their events land there) and every 15 s
  useEffect(() => {
    if (mode === "console") return;
    const t = setTimeout(() => void load(undefined), 400);
    return () => clearTimeout(t);
  }, [mode, load, plans]);
  useEffect(() => {
    if (mode === "console") return;
    const t = setInterval(() => void load(undefined), 15000);
    return () => clearInterval(t);
  }, [mode, load]);

  const entries = useMemo(() => {
    const live = consoleLines.map(fromConsole);
    const out: Entry[] = [...live, ...changes.map(fromChange)];
    if (mode === "journal") {
      // the live console already shows this session's commands; drop the matching command events
      const sent = consoleLines.filter((l) => l.dir === "out");
      for (const e of events) {
        if (e.type === "command") {
          const line = str((e.payload as Record<string, unknown> | null)?.["line"]);
          if (sent.some((l) => l.text === line && Math.abs(l.ts - e.ts) < 3000)) continue;
        }
        out.push(fromEvent(e));
      }
    }
    const q = query.trim().toLowerCase();
    return out
      .filter((e) => kinds.has(e.kind))
      .filter((e) => !q || `${e.label} ${e.text} ${e.code ?? ""}`.toLowerCase().includes(q))
      .sort((a, b) => (mode === "console" ? a.ts - b.ts : b.ts - a.ts))
      .slice(mode === "console" ? -800 : 0, mode === "console" ? undefined : 800);
  }, [consoleLines, changes, events, kinds, query, mode]);

  // console reads top-to-bottom and sticks to the newest line
  useEffect(() => {
    if (mode !== "console") return;
    const el = box.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [entries, mode]);

  const filtered = query.trim() !== "" || (mode === "journal" && kinds.size < KINDS.length);

  const toggle = (k: Kind) =>
    setKinds((s) => {
      const n = new Set(s);
      if (n.has(k)) n.delete(k);
      else n.add(k);
      return n;
    });

  return (
    <div className={`journal mode-${mode}`}>
      <div className="jfilters">
        <input
          type="search"
          className="jsearch"
          aria-label="Search the journal"
          placeholder={mode === "console" ? "Filter lines…" : "Search commands, replies, offsets…"}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        {mode === "journal" && (
          <div className="jchips" role="group" aria-label="Filter by kind">
            {KINDS.map((k) => (
              <button key={k} className={`chip ${kinds.has(k) ? "on" : ""}`} aria-pressed={kinds.has(k)} title={`Show or hide ${KIND_LABEL[k].toLowerCase()} entries`} onClick={() => toggle(k)}>
                {KIND_LABEL[k]}
              </button>
            ))}
          </div>
        )}
        {mode === "journal" && (
          <button className="small" disabled={loading} title="Reload the journal" onClick={() => void load(undefined)}>
            Refresh
          </button>
        )}
      </div>
      {error && <div className="small bad jerr">Events: {error}</div>}
      <div className="jlist" ref={box} role="log" aria-live={mode === "console" ? "polite" : "off"}>
        {entries.map((e) => (
          <Row key={e.key} e={e} />
        ))}
        {entries.length === 0 && (loading || filtered ? <div className="empty">{loading ? "Loading…" : "Nothing matches."}</div> : <JournalEmpty mode={mode} />)}
        {mode === "journal" && next !== undefined && (
          <div className="jmore">
            <button className="small" disabled={loading} title="Load earlier entries" onClick={() => void load(next)}>
              Load older
            </button>
          </div>
        )}
      </div>
      {mode === "console" && <Mdi />}
    </div>
  );
}
