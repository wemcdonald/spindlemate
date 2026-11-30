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

  close(): void {
    this.db.close();
  }
}
