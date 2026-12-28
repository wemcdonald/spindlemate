import type Database from "better-sqlite3";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { DEFAULT_PUSH_PREFS, type ClientMessage, type PushActionId, type PushDevicePublic, type PushKind, type PushPrefs, type ServerMessage } from "@spindlemate/protocol";
import type { ApnsRequest, ApnsSender } from "./apns.js";
import { Attention, type AttentionMemory, type JobView, type OpenItem } from "./attention.js";

/** A request has to last this long before a phone buzzes, so what answers itself never does. */
export const SETTLE_MS = 1500;
/** Someone at a browser gets this long to answer there first. */
export const PRESENT_MS = 20_000;
/** "Still waiting" reminders, after the first alert. */
export const REMIND_MS = [10 * 60_000, 30 * 60_000];
/** Two things that finish together (a file, then its plan) are one notification: the last. */
export const DONE_MS = 3000;
/** The Live Activity's progress moves at most this often; a change of state goes out at once. */
export const LIVE_EVERY_MS = 60_000;
/** A job shorter than this gets no Live Activity. */
export const LIVE_MIN_MS = 120_000;
/** Without an update for this long, the Lock Screen marks the job's numbers as old. */
const LIVE_STALE_S = 5 * 60;
const RETRY_MS = [3000, 15_000];

interface Row {
  id: string;
  secret: string;
  name: string;
  model: string | null;
  token: string | null;
  env: "sandbox" | "production";
  topic: string;
  prefs: string;
  live: string;
  created_at: number;
  seen_at: number;
  last_error: string | null;
}

/** One phone's Live Activity. */
interface Live {
  startToken?: string | undefined;
  /** the job its activity shows */
  key?: string | undefined;
  updateToken?: string | undefined;
  sent?: { sig: string; percent: number; endsAt: number | undefined; at: number } | undefined;
}

export interface DeviceInput {
  name: string;
  model?: string | undefined;
  token?: string | undefined;
  env: "sandbox" | "production";
  topic: string;
}

/** What has been waiting, and whether the phones know. */
interface Open {
  since: number;
  sentAt?: number | undefined;
  reminders: number;
}

export interface PushDeps {
  db: Database.Database;
  /** undefined: no Apple key, so nothing is sent (phones can still register). */
  sender: ApnsSender | undefined;
  /** Someone is at a browser right now. */
  present: () => boolean;
  log: (type: string, payload: unknown) => void;
  memory?: { load(): unknown; save(v: unknown): void } | undefined;
  now?: () => number;
}

const sha = (s: string): string => createHash("sha256").update(s).digest("hex");
/** APNs wants at most 64 bytes. */
const collapse = (key: string): string => sha(key).slice(0, 32);

/** Which one-off messages are worth a notification. The rest stay toasts. */
function noticeKind(m: Extract<ServerMessage, { type: "notify" }>, alarmed: boolean): PushKind | undefined {
  if (m.level === "success" && /^(Job|Plan|Run) finished/.test(m.title)) return "done";
  if (/^(Plan finished|Job ended during a restart)/.test(m.title)) return "alarm"; // ended, but it couldn't see how
  // an alarm has its own notification
  if (m.level === "error" && /^(Job|Plan) failed/.test(m.title)) return alarmed && /alarm/i.test(m.body ?? "") ? undefined : "alarm";
  return undefined;
}

export class PushService {
  readonly attention: Attention;
  private open: Record<string, Open>;
  private readonly now: () => number;
  private done: { title: string; body: string; at: number } | undefined;
  private lastReply = new Map<string, string>();
  private timer: NodeJS.Timeout | undefined;
  private sending = new Set<Promise<unknown>>();

  constructor(private readonly d: PushDeps) {
    this.now = d.now ?? Date.now;
    d.db.exec(`CREATE TABLE IF NOT EXISTS push_devices (
      id TEXT PRIMARY KEY, secret TEXT NOT NULL UNIQUE, name TEXT NOT NULL, model TEXT, token TEXT,
      env TEXT NOT NULL, topic TEXT NOT NULL, prefs TEXT NOT NULL, live TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL, seen_at INTEGER NOT NULL, last_error TEXT
    )`);
    const saved = (d.memory?.load() ?? {}) as { open?: Record<string, Open>; attention?: AttentionMemory };
    this.open = saved.open ?? {};
    this.attention = new Attention(saved.attention, this.now);
  }

  get configured(): boolean {
    return this.d.sender !== undefined;
  }

  start(): void {
    this.timer = setInterval(() => this.safely(() => this.tick()), 1000);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    clearInterval(this.timer);
    // give what's on its way a moment, but never hold up a stop
    await Promise.race([this.settled().then(() => this.d.sender?.close()), new Promise((res) => setTimeout(res, 2000))]);
  }

  /** Resolves when nothing is on its way to Apple. */
  async settled(): Promise<void> {
    while (this.sending.size) await Promise.allSettled([...this.sending]);
  }

  // --- phones ---

  private rows(): Row[] {
    return this.d.db.prepare("SELECT * FROM push_devices ORDER BY created_at").all() as Row[];
  }

  private row(id: string): Row | undefined {
    return this.d.db.prepare("SELECT * FROM push_devices WHERE id = ?").get(id) as Row | undefined;
  }

  list(): PushDevicePublic[] {
    return this.rows().map((r) => ({
      id: r.id,
      name: r.name,
      model: r.model ?? undefined,
      prefs: prefsOf(r),
      hasToken: r.token !== null,
      createdAt: r.created_at,
      seenAt: r.seen_at,
      lastError: r.last_error ?? undefined,
    }));
  }

  /** Adds a phone. `secret` is what it signs its calls with; only its hash is kept. */
  register(i: DeviceInput): { id: string; secret: string } {
    // the same install registering again (its secret was lost): one row, not two notifications
    if (i.token) this.d.db.prepare("DELETE FROM push_devices WHERE token = ?").run(i.token);
    const id = randomUUID();
    const secret = `sm_${randomBytes(32).toString("base64url")}`;
    const now = this.now();
    this.d.db
      .prepare("INSERT INTO push_devices (id, secret, name, model, token, env, topic, prefs, created_at, seen_at) VALUES (?,?,?,?,?,?,?,?,?,?)")
      .run(id, sha(secret), i.name, i.model ?? null, i.token ?? null, i.env, i.topic, JSON.stringify(DEFAULT_PUSH_PREFS), now, now);
    return { id, secret };
  }

  update(id: string, i: DeviceInput): void {
    // no token means iOS hasn't given one (or notifications are off now): don't keep a dead one
    this.d.db.prepare("UPDATE push_devices SET name=?, model=?, token=?, env=?, topic=?, seen_at=?, last_error=NULL WHERE id=?").run(i.name, i.model ?? null, i.token ?? null, i.env, i.topic, this.now(), id);
  }

  setPrefs(id: string, prefs: Partial<PushPrefs>): boolean {
    const r = this.row(id);
    if (!r) return false;
    const next = prefsOf(r);
    for (const k of Object.keys(DEFAULT_PUSH_PREFS) as PushKind[]) if (typeof prefs[k] === "boolean") next[k] = prefs[k];
    this.d.db.prepare("UPDATE push_devices SET prefs=? WHERE id=?").run(JSON.stringify(next), id);
    return true;
  }

  remove(id: string): void {
    this.d.db.prepare("DELETE FROM push_devices WHERE id=?").run(id);
  }

  verify(secret: string): string | undefined {
    return (this.d.db.prepare("SELECT id FROM push_devices WHERE secret = ?").get(sha(secret)) as { id: string } | undefined)?.id;
  }

  signOutAll(): void {
    this.d.db.prepare("DELETE FROM push_devices").run();
  }

  // --- what happens on the machine ---

  /** A fault here must never reach the machine's own message path. */
  private safely(fn: () => void): void {
    try {
      fn();
    } catch (e) {
      this.d.log("push.error", { error: e instanceof Error ? e.message : String(e) });
    }
  }

  observe(m: ServerMessage): void {
    this.safely(() => this.take(m));
  }

  private take(m: ServerMessage): void {
    this.attention.feed(m);
    if (m.type === "notify") {
      const kind = noticeKind(m, this.attention.items().some((i) => i.key.startsWith("alarm-")));
      const body = m.title === "Job finished" ? (this.attention.jobName ?? "") : (m.body ?? "");
      if (kind === "done") this.done = { title: m.title, body, at: this.now() };
      else if (kind) this.alert(kind, m.topic ?? `notice-${this.now()}`, { title: m.title, body, category: "INFO" });
    }
    if (m.type === "copilot") {
      const e = m.event;
      if (e.kind === "message" && e.message.role === "assistant") this.lastReply.set(e.conversationId, e.message.text);
      if (e.kind === "done") {
        const text = this.lastReply.get(e.conversationId);
        this.lastReply.delete(e.conversationId);
        // a plan it proposed has its own notification
        if (e.stop === "end_turn" && text && !this.d.present()) this.alert("copilot", `chat-${e.conversationId}`, { title: "Copilot", body: plain(text), category: "INFO" });
      }
    }
  }

  /** Once a second: send what has waited long enough, take back what's answered, move the Live Activity. */
  tick(): void {
    const now = this.now();
    const items = this.attention.items();
    const present = this.d.present();
    const live = new Set(items.map((i) => i.key));
    const before = JSON.stringify([this.open, this.attention.memory]);
    const resolved = Object.keys(this.open).filter((k) => !live.has(k));
    for (const i of items) {
      const o = (this.open[i.key] ??= { since: now, reminders: 0 });
      if (o.sentAt === undefined) {
        const wait = i.kind === "alarm" ? 0 : present ? PRESENT_MS : SETTLE_MS;
        if (now - o.since < wait) continue;
        o.sentAt = now;
        this.alert(i.kind, i.key, i);
      } else if ((i.kind === "needs" || i.kind === "alarm") && o.reminders < REMIND_MS.length && now - o.sentAt >= REMIND_MS[o.reminders]!) {
        o.reminders++;
        if (!present) this.alert(i.kind, i.key, { ...i, title: `Still waiting: ${i.title}` });
      }
    }
    const told = resolved.filter((k) => this.open[k]?.sentAt !== undefined);
    for (const k of resolved) delete this.open[k];
    if (told.length) this.takeBack(told);
    if (this.done && now - this.done.at >= DONE_MS) {
      const { title, body, at } = this.done;
      this.done = undefined;
      if (!present) this.alert("done", `done-${at}`, { title, body, category: "INFO" });
    }
    if (JSON.stringify([this.open, this.attention.memory]) !== before) this.d.memory?.save({ open: this.open, attention: this.attention.memory });
    this.moveLive(now);
  }

  /** The keys still waiting, so the app can clear what it missed. */
  waiting(): { keys: string[]; badge: number } {
    const items = this.attention.items();
    return { keys: items.map((i) => i.key), badge: items.length };
  }

  /** The message a button sends, if what it answers is still waiting. */
  answer(key: string, action: PushActionId): ClientMessage | undefined {
    const job = this.attention.jobView();
    if (job?.key === key) return this.attention.jobActions()[action];
    return this.attention.items().find((i) => i.key === key)?.actions[action];
  }

  // --- sending ---

  private alert(kind: PushKind, key: string, n: Pick<OpenItem, "title" | "body" | "category"> & { planId?: string | undefined }, only?: string): void {
    const urgent = kind === "needs" || kind === "alarm";
    const payload = {
      aps: {
        alert: { title: n.title, body: n.body },
        sound: "default",
        badge: this.waiting().badge,
        category: n.category,
        "thread-id": kind,
        "interruption-level": urgent ? "time-sensitive" : "active",
        "relevance-score": kind === "alarm" ? 1 : kind === "needs" ? 0.9 : 0.4,
      },
      sm: { key, kind, ...(n.planId ? { planId: n.planId } : {}) },
    };
    let sent = 0;
    for (const r of this.rows()) {
      if (r.token === null || (only !== undefined ? r.id !== only : !prefsOf(r)[kind])) continue;
      sent++;
      this.send(r, { token: r.token, pushType: "alert", priority: 10, collapseId: collapse(key), expiration: Math.floor(this.now() / 1000) + 3600, payload });
    }
    if (sent) this.d.log("push.sent", { kind, key, title: n.title, phones: sent });
  }

  test(id: string): boolean {
    if (!this.row(id)?.token) return false;
    this.alert("done", `test-${this.now()}`, { title: "Notifications work", body: "This is a test from Spindlemate.", category: "INFO" }, id);
    return true;
  }

  /** Clears answered notifications from the phones (a silent push; iOS delivers these when it suits). */
  private takeBack(keys: string[]): void {
    const { badge } = this.waiting();
    for (const r of this.rows()) if (r.token !== null) this.send(r, { token: r.token, pushType: "background", priority: 5, expiration: Math.floor(this.now() / 1000) + 3600, payload: { aps: { "content-available": 1 }, sm: { resolved: keys, badge } } });
  }

  private send(r: Row, q: Omit<ApnsRequest, "env" | "topic">, live = false): void {
    const sender = this.d.sender;
    if (!sender) return;
    const p = (async () => {
      for (let attempt = 0; ; attempt++) {
        let why: string;
        try {
          const a = await sender.send({ ...q, env: r.env, topic: r.topic });
          if (a.status === 200) {
            if (!live) this.d.db.prepare("UPDATE push_devices SET last_error=NULL WHERE id=? AND last_error IS NOT NULL").run(r.id);
            return;
          }
          why = a.reason ?? `status ${a.status}`;
          if (a.status === 410 || why === "BadDeviceToken" || why === "ExpiredToken") {
            // the app is gone, or this token is: the app sends a new one when it next opens
            if (live) this.setLive(r.id, (l) => (l.updateToken === q.token ? { ...l, updateToken: undefined } : l.startToken === q.token ? { ...l, startToken: undefined } : l));
            else this.d.db.prepare("UPDATE push_devices SET token=NULL WHERE id=? AND token=?").run(r.id, q.token);
          }
          if (a.status < 500 && a.status !== 429 && why !== "ExpiredProviderToken") return this.failed(r, why, live);
        } catch (e) {
          why = e instanceof Error ? e.message : String(e);
        }
        const wait = RETRY_MS[attempt];
        if (wait === undefined) return this.failed(r, why, live);
        await new Promise((res) => setTimeout(res, wait).unref());
      }
    })().catch((e: unknown) => this.d.log("push.error", { error: String(e) }));
    this.sending.add(p);
    void p.finally(() => this.sending.delete(p));
  }

  private failed(r: Row, why: string, live: boolean): void {
    this.d.log("push.failed", { phone: r.name, why, live });
    if (!live) this.d.db.prepare("UPDATE push_devices SET last_error=? WHERE id=?").run(why, r.id);
  }

  // --- Live Activity ---

  private setLive(id: string, fn: (l: Live) => Live): void {
    const r = this.row(id);
    if (r) this.d.db.prepare("UPDATE push_devices SET live=? WHERE id=?").run(JSON.stringify(fn(JSON.parse(r.live) as Live)), id);
  }

  /** iOS's tokens for a phone's Live Activity: one to start any, one to update the job's. */
  liveTokens(id: string, t: { startToken?: string | undefined; key?: string | undefined; updateToken?: string | undefined }): void {
    this.setLive(id, (l) => ({
      ...l,
      ...(t.startToken ? { startToken: t.startToken } : {}),
      // a token for an older job's activity isn't this one's; `sent` cleared so the next tick updates it at once
      ...(t.updateToken && t.key === l.key ? { updateToken: t.updateToken, sent: undefined } : {}),
    }));
  }

  private moveLive(now: number): void {
    const v = this.attention.jobView();
    if (!v) return;
    const going = v.phase === "running" || v.phase === "paused" || v.phase === "toolchange";
    for (const r of this.rows()) {
      const l = JSON.parse(r.live) as Live;
      const state = contentState(v);
      const sig = `${v.phase}|${v.detail ?? ""}`;
      const next = { sig, percent: v.percent, endsAt: v.endsAt, at: now };
      const s = Math.floor(now / 1000);
      if (l.key !== v.key) {
        const long = v.phase !== "running" || v.endsAt === undefined || v.endsAt - now >= LIVE_MIN_MS;
        if (!going || !long || !l.startToken || !prefsOf(r).live) continue;
        this.setLive(r.id, (x) => ({ startToken: x.startToken, key: v.key, sent: next }));
        this.send(r, {
          token: l.startToken,
          pushType: "liveactivity",
          priority: 10,
          expiration: s + LIVE_STALE_S,
          payload: {
            aps: {
              timestamp: s,
              event: "start",
              "attributes-type": "JobAttributes",
              attributes: { key: v.key, name: v.name },
              "content-state": state,
              "stale-date": s + LIVE_STALE_S,
              "input-push-token": 1,
              alert: { title: "Job running", body: v.name },
            },
          },
        }, true);
        continue;
      }
      if (!l.updateToken) continue; // its token hasn't come yet
      if (!going) {
        this.setLive(r.id, (x) => ({ startToken: x.startToken }));
        // keep how it ended on the Lock Screen for a while
        this.send(r, { token: l.updateToken, pushType: "liveactivity", priority: 10, expiration: s + 4 * 3600, payload: { aps: { timestamp: s, event: "end", "content-state": state, "dismissal-date": s + 15 * 60 } } }, true);
        continue;
      }
      const urgent = l.sent?.sig !== sig;
      const moved = l.sent !== undefined && now - l.sent.at >= LIVE_EVERY_MS;
      if (!urgent && !moved) continue;
      this.setLive(r.id, (x) => ({ ...x, sent: next }));
      this.send(r, { token: l.updateToken, pushType: "liveactivity", priority: urgent ? 10 : 5, expiration: s + LIVE_STALE_S, payload: { aps: { timestamp: s, event: "update", "content-state": state, "stale-date": s + LIVE_STALE_S } } }, true);
    }
  }
}

function prefsOf(r: Row): PushPrefs {
  return { ...DEFAULT_PUSH_PREFS, ...(JSON.parse(r.prefs) as Partial<PushPrefs>) };
}

/** JobAttributes.ContentState in the app: times are Unix seconds. */
function contentState(v: JobView): Record<string, unknown> {
  return { phase: v.phase, percent: v.percent, ...(v.endsAt !== undefined ? { endsAt: Math.round(v.endsAt / 1000) } : {}), ...(v.detail ? { detail: v.detail } : {}) };
}

/** A chat reply as notification text: no Markdown marks, first lines only. */
function plain(md: string): string {
  const t = md
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^#+\s*/gm, "")
    .replace(/[*_`>]/g, "")
    .replace(/\n{2,}/g, "\n")
    .trim();
  return t.length > 300 ? `${t.slice(0, 299)}…` : t;
}
