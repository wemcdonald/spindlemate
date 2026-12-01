/**
 * One agent per Part. A copilot conversation is tagged with the part that was open when it began
 * ("" = the general controller agent). Opening a part switches the live agent: the copilot
 * continues that part's latest conversation, other agents' turns are cancelled, and a part agent
 * that is no longer live gives up the AI lock.
 */
import { EventEmitter } from "node:events";
import type Database from "better-sqlite3";
import type { AiHolder, AiLockService } from "./aiLock.js";

export interface PartAgentsOptions {
  lock: AiLockService;
  /** Display name of a part (for lock holder labels). */
  partName: (partId: string) => string | undefined;
  /** Cancel an in-flight copilot turn. */
  cancel?: (conversationId: string) => void;
  /** Conversations with a turn in flight. */
  busyConversations?: () => string[];
}

export class PartAgents extends EventEmitter<{ openPart: [string | undefined] }> {
  private active: string | undefined;

  constructor(
    private db: Database.Database,
    private o: PartAgentsOptions,
  ) {
    super();
    db.exec(`CREATE TABLE IF NOT EXISTS part_conversations (conversation TEXT PRIMARY KEY, part TEXT NOT NULL, created INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS part_conversations_part ON part_conversations(part, created);
      CREATE TABLE IF NOT EXISTS project_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);`);
    const r = db.prepare("SELECT value FROM project_state WHERE key = 'openPart'").get() as { value: string } | undefined;
    this.active = r && r.value !== "" ? r.value : undefined;
  }

  get openPart(): string | undefined {
    return this.active;
  }

  /** Switch the live agent to a part (undefined = the controller agent). */
  open(partId: string | undefined): void {
    if (partId === this.active) return;
    const prev = this.active;
    this.active = partId;
    this.db.prepare("INSERT INTO project_state (key, value) VALUES ('openPart', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(partId ?? "");
    for (const id of this.o.busyConversations?.() ?? []) if (this.partOf(id) !== partId) this.o.cancel?.(id);
    const holder = this.o.lock.state.holder;
    if (holder?.kind === "part_agent" && holder.partId !== partId) this.o.lock.release(`part switched from ${prev ?? "(none)"}`);
    this.emit("openPart", partId);
  }

  /** The conversation the live agent continues (latest one tagged with the open part). */
  current(): string | undefined {
    return this.conversationFor(this.active);
  }

  conversationFor(partId: string | undefined): string | undefined {
    const r = this.db.prepare("SELECT conversation FROM part_conversations WHERE part = ? ORDER BY created DESC, rowid DESC LIMIT 1").get(partId ?? "") as { conversation: string } | undefined;
    return r?.conversation;
  }

  /** Tag a new conversation with the part open right now. */
  created(conversationId: string): void {
    this.db.prepare("INSERT OR IGNORE INTO part_conversations (conversation, part, created) VALUES (?, ?, ?)").run(conversationId, this.active ?? "", Date.now());
  }

  /** The part a conversation belongs to (undefined = controller agent, also for untagged legacy conversations). */
  partOf(conversationId: string): string | undefined {
    const r = this.db.prepare("SELECT part FROM part_conversations WHERE conversation = ?").get(conversationId) as { part: string } | undefined;
    return r && r.part !== "" ? r.part : undefined;
  }

  holderFor(conversationId: string): AiHolder {
    const part = this.partOf(conversationId);
    return part ? { kind: "part_agent", partId: part, name: this.o.partName(part) ?? part } : { kind: "controller_agent" };
  }

  /** The live agent as a lock holder (for the UI's "take over"). */
  liveHolder(kind: "controller_agent" | "part_agent"): AiHolder {
    if (kind === "controller_agent" || !this.active) return { kind: "controller_agent" };
    return { kind: "part_agent", partId: this.active, name: this.o.partName(this.active) ?? this.active };
  }
}
