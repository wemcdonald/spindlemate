import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export interface EventRow {
  id: number;
  ts: number;
  source: string;
  type: string;
  payload: unknown;
}

/** Append-only event log (groundwork for copilot context, audit, V2 routines). */
export class Store {
  readonly db: Database.Database;
  private insert: Database.Statement;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path);
    this.db.pragma("journal_mode = WAL");
    this.db.exec(`CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER NOT NULL,
      source TEXT NOT NULL,
      type TEXT NOT NULL,
      payload TEXT NOT NULL
    ); CREATE INDEX IF NOT EXISTS events_ts ON events(ts);`);
    this.insert = this.db.prepare("INSERT INTO events (ts, source, type, payload) VALUES (?, ?, ?, ?)");
    this.db.exec("CREATE TABLE IF NOT EXISTS server_state (k TEXT PRIMARY KEY, updated INTEGER NOT NULL, json TEXT NOT NULL)");
  }

  /**
   * Work in progress that must survive a restart (the job being played, what a run is waiting on,
   * open drafts), one JSON value per key. `undefined` removes the key.
   */
  setState(key: string, value: unknown): void {
    if (value === undefined) this.db.prepare("DELETE FROM server_state WHERE k = ?").run(key);
    else this.db.prepare("INSERT INTO server_state (k, updated, json) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET updated=excluded.updated, json=excluded.json").run(key, Date.now(), JSON.stringify(value));
  }

  getState<T>(key: string): T | undefined {
    const r = this.db.prepare("SELECT json FROM server_state WHERE k = ?").get(key) as { json: string } | undefined;
    return r ? (JSON.parse(r.json) as T) : undefined;
  }

  /** Every value whose key starts with `prefix`, by key. */
  statesWithPrefix<T>(prefix: string): [string, T][] {
    const rows = this.db.prepare("SELECT k, json FROM server_state WHERE substr(k, 1, ?) = ? ORDER BY updated").all(prefix.length, prefix) as { k: string; json: string }[];
    return rows.map((r) => [r.k, JSON.parse(r.json) as T]);
  }

  log(source: string, type: string, payload: unknown): void {
    this.insert.run(Date.now(), source, type, JSON.stringify(payload));
  }

  recent(limit = 200): EventRow[] {
    const rows = this.db.prepare("SELECT * FROM events ORDER BY id DESC LIMIT ?").all(limit) as {
      id: number;
      ts: number;
      source: string;
      type: string;
      payload: string;
    }[];
    return rows.map((r) => ({ ...r, payload: JSON.parse(r.payload) as unknown }));
  }

  /** Newest-first page of events, optionally before an id and filtered by type/source. */
  page(o: { before: number | undefined; limit: number; type: string | undefined; source: string | undefined }): EventRow[] {
    const where: string[] = [];
    const args: (string | number)[] = [];
    if (o.before !== undefined) {
      where.push("id < ?");
      args.push(o.before);
    }
    if (o.type !== undefined) {
      where.push("type = ?");
      args.push(o.type);
    }
    if (o.source !== undefined) {
      where.push("source = ?");
      args.push(o.source);
    }
    const sql = `SELECT * FROM events ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id DESC LIMIT ?`;
    const rows = this.db.prepare(sql).all(...args, o.limit) as { id: number; ts: number; source: string; type: string; payload: string }[];
    return rows.map((r) => ({ ...r, payload: JSON.parse(r.payload) as unknown }));
  }

  distinct(column: "type" | "source"): string[] {
    return (this.db.prepare(`SELECT DISTINCT ${column} AS v FROM events ORDER BY v`).all() as { v: string }[]).map((r) => r.v);
  }

  close(): void {
    this.db.close();
  }
}
