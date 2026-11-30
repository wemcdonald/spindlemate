import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import type { CopilotConversationSummary, CopilotDisplayMessage } from "@mc/protocol";
import type { NativeMessage } from "./provider.js";

export interface Conversation extends CopilotConversationSummary {
  /** Provider-native history, sent back to the provider verbatim. */
  history: NativeMessage[];
  /** What the chat UI shows. */
  display: CopilotDisplayMessage[];
}

interface ConvRow {
  id: string;
  title: string;
  provider: string;
  created: number;
  updated: number;
}

/**
 * Conversations in SQLite: `conversations` (one row each) and `conversation_messages`
 * (append-only; kind 'native' = provider-native history entry, 'display' = transcript entry).
 */
export class ConversationStore {
  private cache = new Map<string, Conversation>();

  constructor(private db: Database.Database) {
    db.exec(`CREATE TABLE IF NOT EXISTS conversations (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, provider TEXT NOT NULL, created INTEGER NOT NULL, updated INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS conversation_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT, conversation TEXT NOT NULL, ts INTEGER NOT NULL, kind TEXT NOT NULL, json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS conversation_messages_conv ON conversation_messages(conversation, id);`);
  }

  create(provider: string, title: string): Conversation {
    const now = Date.now();
    const c: Conversation = { id: randomUUID(), title: title.slice(0, 80) || "New conversation", provider, createdAt: now, updatedAt: now, history: [], display: [] };
    this.db.prepare("INSERT INTO conversations (id, title, provider, created, updated) VALUES (?, ?, ?, ?, ?)").run(c.id, c.title, c.provider, now, now);
    this.cache.set(c.id, c);
    return c;
  }

  get(id: string): Conversation | undefined {
    const hit = this.cache.get(id);
    if (hit) return hit;
    const r = this.db.prepare("SELECT * FROM conversations WHERE id = ?").get(id) as ConvRow | undefined;
    if (!r) return undefined;
    const rows = this.db.prepare("SELECT kind, json FROM conversation_messages WHERE conversation = ? ORDER BY id").all(id) as { kind: string; json: string }[];
    const c: Conversation = { id: r.id, title: r.title, provider: r.provider, createdAt: r.created, updatedAt: r.updated, history: [], display: [] };
    for (const row of rows) {
      if (row.kind === "native") c.history.push(JSON.parse(row.json) as NativeMessage);
      else c.display.push(JSON.parse(row.json) as CopilotDisplayMessage);
    }
    this.cache.set(id, c);
    return c;
  }

  appendNative(c: Conversation, msgs: NativeMessage[]): void {
    const ins = this.db.prepare("INSERT INTO conversation_messages (conversation, ts, kind, json) VALUES (?, ?, 'native', ?)");
    const now = Date.now();
    this.db.transaction(() => {
      for (const m of msgs) ins.run(c.id, now, JSON.stringify(m));
      this.touch(c, now);
    })();
    c.history.push(...msgs);
  }

  appendDisplay(c: Conversation, m: CopilotDisplayMessage): void {
    this.db.prepare("INSERT INTO conversation_messages (conversation, ts, kind, json) VALUES (?, ?, 'display', ?)").run(c.id, m.ts, JSON.stringify(m));
    this.touch(c, m.ts);
    c.display.push(m);
  }

  rename(c: Conversation, title: string): void {
    c.title = title.slice(0, 80) || c.title;
    this.db.prepare("UPDATE conversations SET title = ? WHERE id = ?").run(c.title, c.id);
  }

  list(limit = 30): CopilotConversationSummary[] {
    const rows = this.db.prepare("SELECT * FROM conversations ORDER BY updated DESC LIMIT ?").all(limit) as ConvRow[];
    return rows.map((r) => ({ id: r.id, title: r.title, provider: r.provider, createdAt: r.created, updatedAt: r.updated }));
  }

  private touch(c: Conversation, ts: number): void {
    c.updatedAt = ts;
    this.db.prepare("UPDATE conversations SET updated = ? WHERE id = ?").run(ts, c.id);
  }
}

export function summaryOf(c: Conversation): CopilotConversationSummary {
  return { id: c.id, title: c.title, provider: c.provider, createdAt: c.createdAt, updatedAt: c.updatedAt };
}
