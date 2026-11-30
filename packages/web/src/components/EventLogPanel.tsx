import { useCallback, useEffect, useRef, useState } from "react";
import type { EventsPage } from "@mc/protocol";
import { api, errorMessage } from "../api.ts";
import { Collapsible } from "./Collapsible.tsx";

type Ev = EventsPage["events"][number];
const PAGE = 50;

function EventLogBody() {
  const [events, setEvents] = useState<Ev[]>([]);
  const [next, setNext] = useState<number | undefined>();
  const [types, setTypes] = useState<string[]>([]);
  const [sources, setSources] = useState<string[]>([]);
  const [type, setType] = useState("");
  const [source, setSource] = useState("");
  const [error, setError] = useState<string | undefined>();
  const [loading, setLoading] = useState(false);
  const seq = useRef(0);

  const load = useCallback(
    async (before: number | undefined) => {
      const mine = ++seq.current;
      setLoading(true);
      setError(undefined);
      const q = new URLSearchParams({ limit: String(PAGE) });
      if (before !== undefined) q.set("before", String(before));
      if (type) q.set("type", type);
      if (source) q.set("source", source);
      try {
        const page = await api<EventsPage>("GET", `/api/events?${q}`);
        if (mine !== seq.current) return;
        setEvents((prev) => (before === undefined ? page.events : [...prev, ...page.events]));
        setNext(page.nextBefore);
        setTypes(page.types);
        setSources(page.sources);
      } catch (e) {
        if (mine === seq.current) setError(errorMessage(e));
      } finally {
        if (mine === seq.current) setLoading(false);
      }
    },
    [type, source],
  );

  useEffect(() => {
    void load(undefined);
  }, [load]);

  return (
    <>
      <div className="btnrow tight">
        <select value={type} onChange={(e) => setType(e.target.value)} aria-label="Filter by type">
          <option value="">All types</option>
          {types.map((t) => <option key={t}>{t}</option>)}
        </select>
        <select value={source} onChange={(e) => setSource(e.target.value)} aria-label="Filter by source">
          <option value="">All sources</option>
          {sources.map((s) => <option key={s}>{s}</option>)}
        </select>
        <button disabled={loading} onClick={() => void load(undefined)}>Refresh</button>
      </div>
      {error && <div className="bad small">{error}</div>}
      <div className="eventlist">
        {events.map((e) => (
          <div key={e.id} className="event">
            <div className="event-head">
              <span className="dim">{new Date(e.ts).toLocaleString()}</span>
              <span className="chip">{e.source}</span>
              <strong>{e.type}</strong>
            </div>
            <code className="event-payload">{JSON.stringify(e.payload)}</code>
          </div>
        ))}
        {events.length === 0 && !loading && <div className="dim">No events.</div>}
      </div>
      {next !== undefined && (
        <div className="btnrow tight">
          <button disabled={loading} onClick={() => void load(next)}>Load more</button>
        </div>
      )}
    </>
  );
}

export function EventLogPanel() {
  return (
    <Collapsible title="Event log">
      <EventLogBody />
    </Collapsible>
  );
}
