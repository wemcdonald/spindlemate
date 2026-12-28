import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import type { CopilotConversationSummary, CopilotDisplayMessage } from "@spindlemate/protocol";
import { sniffImage, type ImageInput, type ImageType } from "./images.js";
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
    CREATE INDEX IF NOT EXISTS conversation_messages_conv ON conversation_messages(conversation, id);
    CREATE TABLE IF NOT EXISTS conversation_briefs (conversation TEXT PRIMARY KEY, pinned TEXT NOT NULL, told TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS conversation_images (id TEXT PRIMARY KEY, ts INTEGER NOT NULL, type TEXT NOT NULL, bytes BLOB NOT NULL);`);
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

  /** Replace the newest history entry (a user turn the provider refused). */
  replaceLastNative(c: Conversation, m: NativeMessage): void {
    this.db.prepare("UPDATE conversation_messages SET json = ? WHERE id = (SELECT MAX(id) FROM conversation_messages WHERE conversation = ? AND kind = 'native')").run(JSON.stringify(m), c.id);
    c.history[c.history.length - 1] = m;
  }

  /** Keep a photo for the transcript. Returns its id; undefined when the bytes aren't an image the providers take. */
  addImage(bytes: Buffer): string | undefined {
    const type = sniffImage(bytes);
    if (!type) return undefined;
    const id = randomUUID();
    this.db.prepare("INSERT INTO conversation_images (id, ts, type, bytes) VALUES (?, ?, ?, ?)").run(id, Date.now(), type, bytes);
    return id;
  }

  image(id: string): { type: ImageType; bytes: Buffer } | undefined {
    return this.db.prepare("SELECT type, bytes FROM conversation_images WHERE id = ?").get(id) as { type: ImageType; bytes: Buffer } | undefined;
  }

  imageInput(id: string): ImageInput {
    const i = this.image(id);
    if (!i) throw new Error(`No photo ${id}`);
    return { mediaType: i.type, data: i.bytes.toString("base64") };
  }

  appendDisplay(c: Conversation, m: CopilotDisplayMessage): void {
    this.db.prepare("INSERT INTO conversation_messages (conversation, ts, kind, json) VALUES (?, ?, 'display', ?)").run(c.id, m.ts, JSON.stringify(m));
    this.touch(c, m.ts);
    c.display.push(m);
  }

  /**
   * The Part text in this conversation's system prompt, fixed at its first turn (`pinned`), and the
   * latest version the model has been given (`told`). Stored, so a restart sends the same prompt.
   */
  brief(id: string, current: string): { pinned: string; told: string } {
    this.db.prepare("INSERT OR IGNORE INTO conversation_briefs (conversation, pinned, told) VALUES (?, ?, ?)").run(id, current, current);
    return this.db.prepare("SELECT pinned, told FROM conversation_briefs WHERE conversation = ?").get(id) as { pinned: string; told: string };
  }

  setToldBrief(id: string, told: string): void {
    this.db.prepare("UPDATE conversation_briefs SET told = ? WHERE conversation = ?").run(told, id);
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
