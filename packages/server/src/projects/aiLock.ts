/**
 * AI hardware lock: at most one AI holder (a Part agent, the controller agent, or one MCP client)
 * may propose or run plans. Free -> the first AI to ask gets it; held -> others are refused with
 * a clear message. Released after an idle timeout (default 10 min, not while the holder's plan is
 * active), or by the UI (Revoke / Take over). Humans are never locked; Stop is never gated.
 */
import { EventEmitter } from "node:events";
import type { AiLock } from "@spindlemate/protocol";

export type AiHolder = NonNullable<AiLock["holder"]>;

export const DEFAULT_AI_LOCK_IDLE_MS = 10 * 60_000;

export interface AiLockOptions {
  idleTimeoutMs?: number;
  /** True while the holder still has work in flight (a proposed/running/paused plan): never expire then. */
  busy?: (holder: AiHolder) => boolean;
  log?: (source: string, type: string, payload: unknown) => void;
  now?: () => number;
  /** Expiry check interval. Default min(30 s, timeout / 4). */
  checkMs?: number;
}

export type AcquireResult = { ok: true; lock: AiLock } | { ok: false; message: string };

export function sameHolder(a: AiHolder | undefined, b: AiHolder | undefined): boolean {
  if (!a || !b || a.kind !== b.kind) return false;
  if (a.kind === "part_agent" && b.kind === "part_agent") return a.partId === b.partId;
  if (a.kind === "mcp" && b.kind === "mcp") return a.tokenId === b.tokenId;
  return true;
}

export function holderLabel(h: AiHolder): string {
  switch (h.kind) {
    case "part_agent":
      return `the ${h.name} part agent`;
    case "controller_agent":
      return "the controller agent";
    case "mcp":
      return `MCP client "${h.name}"`;
  }
}

export class AiLockService extends EventEmitter<{ lock: [AiLock] }> {
  private holder: AiHolder | undefined;
  private since: number | undefined;
  private lastActive = 0;
  private timer: NodeJS.Timeout;
  readonly idleTimeoutMs: number;

  constructor(private o: AiLockOptions = {}) {
    super();
    this.idleTimeoutMs = o.idleTimeoutMs ?? DEFAULT_AI_LOCK_IDLE_MS;
    this.timer = setInterval(() => this.expire(), o.checkMs ?? Math.max(50, Math.min(30_000, this.idleTimeoutMs / 4)));
    this.timer.unref?.();
  }

  private now(): number {
    return this.o.now?.() ?? Date.now();
  }

  get state(): AiLock {
    return { holder: this.holder, since: this.since, idleTimeoutMs: this.idleTimeoutMs };
  }

  /** Get (or keep) the lock for an AI. Refuses when another AI holds it. */
  acquire(h: AiHolder): AcquireResult {
    this.expire();
    if (this.holder && !sameHolder(this.holder, h)) {
      const idleMin = Math.ceil(this.idleTimeoutMs / 60_000);
      const since = this.since ? new Date(this.since).toISOString().slice(11, 16) : "?";
      return {
        ok: false,
        message: `The machine is held by ${holderLabel(this.holder)} (since ${since} UTC). Only one AI may propose or run plans at a time. Ask Will to release it or take over in the UI, or wait until it has been idle for ${idleMin} min.`,
      };
    }
    const fresh = !this.holder;
    this.holder = h;
    if (fresh) this.since = this.now();
    this.lastActive = this.now();
    if (fresh) {
      this.o.log?.("server", "ai_lock.acquired", { holder: h });
      this.emit("lock", this.state);
    }
    return { ok: true, lock: this.state };
  }

  /** Refusal message, or undefined when `h` holds (or just took) the lock. */
  require(h: AiHolder): string | undefined {
    const r = this.acquire(h);
    return r.ok ? undefined : r.message;
  }

  /** Activity by the holder keeps the lock alive. */
  touch(h: AiHolder): void {
    if (sameHolder(this.holder, h)) this.lastActive = this.now();
  }

  /** UI revoke (or a holder letting go). */
  release(by: string): void {
    if (!this.holder) return;
    this.o.log?.("server", "ai_lock.released", { holder: this.holder, by });
    this.holder = undefined;
    this.since = undefined;
    this.emit("lock", this.state);
  }

  /** UI "Take over": hand the lock to a specific AI regardless of who holds it. */
  take(h: AiHolder, by: string): AiLock {
    const prev = this.holder;
    this.holder = h;
    this.since = this.now();
    this.lastActive = this.now();
    this.o.log?.("server", "ai_lock.taken", { holder: h, from: prev, by });
    this.emit("lock", this.state);
    return this.state;
  }

  /** Release when idle too long (and nothing of the holder's is in flight). */
  expire(): void {
    if (!this.holder) return;
    if (this.o.busy?.(this.holder)) {
      this.lastActive = this.now();
      return;
    }
    if (this.now() - this.lastActive >= this.idleTimeoutMs) {
      this.o.log?.("server", "ai_lock.expired", { holder: this.holder });
      this.holder = undefined;
      this.since = undefined;
      this.emit("lock", this.state);
    }
  }

  close(): void {
    clearInterval(this.timer);
  }
}
