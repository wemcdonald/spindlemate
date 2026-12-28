import { AI_TIER_PREFIX, type AiEffort, type AiModelChoice, type AiModelList, type AiProvider, type AiTierChoice } from "@spindlemate/protocol";
import type { Store } from "../store.js";
import type { AiSettings } from "./provider.js";

/**
 * The models each provider offers, normalized (tier, release time), and the tiers a model setting
 * can follow ("tier:opus" = the newest Opus). The lists are cached in the database: refreshed on
 * start-up and daily for providers that are set up, and when Settings opens with a list older than
 * an hour. Offline, the cache and then the built-in lists below still answer.
 */

export const tierRef = (tier: string): string => `${AI_TIER_PREFIX}${tier}`;

/** The tier a model value follows, if it's a tier ref. */
export function tierOf(model: string | undefined): string | undefined {
  if (!model?.startsWith(AI_TIER_PREFIX)) return undefined;
  return model.slice(AI_TIER_PREFIX.length) || undefined;
}

/** Providers whose model names carry tiers. OpenRouter and custom servers have none. */
export const HAS_TIERS: Record<AiProvider, boolean> = { anthropic: true, openai: true, google: true, xai: true, openrouter: false, custom: false };

/**
 * The model a provider uses until one is chosen: the newest of its main tier. OpenRouter and
 * custom servers have no tiers, so there's nothing to pick until their list is in.
 */
export const DEFAULT_MODELS: Record<AiProvider, string> = { anthropic: "tier:opus", openai: "tier:sol", google: "tier:pro", xai: "tier:grok", openrouter: "", custom: "" };

/** A model as a provider lists it, before normalizing. */
export interface RawModel {
  id: string;
  name?: string | undefined;
  /** Anthropic's family field */
  line?: string | null | undefined;
  /** unix seconds, or an ISO date */
  created?: number | string | null | undefined;
  efforts?: AiEffort[] | undefined;
}

/** One line on when to pick a model, for the Claude families. */
const LINE_NOTES: Record<string, string> = {
  opus: "Most capable. Slower, and costs the most per reply.",
  sonnet: "Faster and cheaper than Opus.",
  haiku: "Fastest and cheapest.",
};

/** Not chat models: left out of the lists. */
const EXCLUDE = /(?:^|[-_./:])(?:text-embedding|embedding|embed|tts|whisper|dall-e|image|imagen|imagine|audio|realtime|transcribe|search|moderation|veo|video|sora|aqa|live|computer-use|robotics|babbage|davinci)(?:$|[-_./:\d])/i;

/** OpenAI variants that are specialist models, not tiers to follow. */
const OPENAI_NOT_TIERS = new Set(["pro", "codex", "chat", "latest", "preview", "oss", "cyber", "rosalind", "law", "deep", "turbo", "instruct"]);

/** The tier of a model, or "exclude" when it isn't a chat model. */
export function classifyModel(provider: AiProvider, id: string, line?: string | null): { tier: string | undefined } | "exclude" {
  if (provider !== "anthropic" && provider !== "openrouter" && EXCLUDE.test(id)) return "exclude";
  switch (provider) {
    case "anthropic":
      return { tier: line ?? /^claude-(opus|sonnet|haiku|fable|mythos)\b/.exec(id)?.[1] ?? undefined };
    case "openai": {
      // gpt-6.2-sol, gpt-5.5, gpt-5.4-mini, gpt-4o-2024-08-06; gpt-5.2-pro and the like aren't tiers
      const m = /^gpt-\d+(?:\.\d+)?o?(?:-([a-z]+))?(?:-\d{4}-\d{2}-\d{2})?$/.exec(id);
      if (!m) return { tier: undefined };
      const v = m[1];
      return { tier: v === undefined ? "gpt" : OPENAI_NOT_TIERS.has(v) ? undefined : v };
    }
    case "google": {
      const m = /^gemini-[\d.]+-(pro|flash-lite|flash)(?:$|-(?:preview|exp|latest|\d))/.exec(id) ?? /^gemini-(pro|flash-lite|flash)-latest$/.exec(id);
      return { tier: m?.[1] };
    }
    case "xai":
      if (/^grok-\d[\w.]*(?:-[\w.]+)*?-(?:fast|mini)(?:$|-)/.test(id)) return { tier: "fast" };
      return { tier: /^grok-\d+(?:[.-]\d)?(?:-\d{4})?(?:-(?:latest|beta|reasoning))?$/.test(id) ? "grok" : undefined };
    case "openrouter":
    case "custom":
      return { tier: undefined };
  }
}

/** Version numbers in an id, up to two, stopping at a date: claude-opus-5-5 → [5, 5], gpt-4o-2024-08-06 → [4]. */
export function versionOf(id: string): number[] {
  const out: number[] = [];
  for (const g of id.match(/\d+/g) ?? []) {
    if (g.length >= 4 || out.length >= 2) break;
    out.push(Number(g));
  }
  return out;
}

function cmpVersion(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? -1) - (b[i] ?? -1);
    if (d !== 0) return d;
  }
  return 0;
}

const unstable = (id: string) => /(?:^|-)(?:preview|exp|experimental|beta|alpha)(?:$|-)/.test(id);

/** Newest first: release time, else the version in the id; then stable before preview, aliases before snapshots. */
function newestFirst(a: AiModelChoice, b: AiModelChoice): number {
  const c = (b.created ?? -Infinity) - (a.created ?? -Infinity);
  if (c !== 0 && Number.isFinite(c)) return c;
  if ((a.created === undefined) !== (b.created === undefined)) return a.created === undefined ? 1 : -1;
  const v = cmpVersion(versionOf(b.id), versionOf(a.id));
  if (v !== 0) return v;
  if (unstable(a.id) !== unstable(b.id)) return unstable(a.id) ? 1 : -1;
  return a.id.length - b.id.length || a.id.localeCompare(b.id);
}

/** The newest model in a tier: the latest release time, else the highest version in its id. */
export function resolveTier(models: readonly AiModelChoice[], tier: string): AiModelChoice | undefined {
  return models.filter((m) => m.tier === tier).sort(newestFirst)[0];
}

/** The model id a setting runs with: a tier ref resolves to its newest model; "" is none. */
export function resolveModelIn(models: readonly AiModelChoice[], model: string | undefined): string | undefined {
  if (!model) return undefined;
  const tier = tierOf(model);
  return tier === undefined ? model : resolveTier(models, tier)?.id;
}

function created(v: RawModel["created"]): number | undefined {
  if (typeof v === "number" && Number.isFinite(v) && v > 0) return v > 1e12 ? Math.floor(v / 1000) : v;
  if (typeof v === "string") {
    const t = Date.parse(v);
    return Number.isFinite(t) ? Math.floor(t / 1000) : undefined;
  }
  return undefined;
}

/** Chat models only, each with its tier and release time; newest first, the newest of each tier featured. */
export function normalizeModels(provider: AiProvider, raw: readonly RawModel[], opts: { keepOrder?: boolean } = {}): AiModelChoice[] {
  const out: AiModelChoice[] = [];
  const seen = new Set<string>();
  for (const r of raw) {
    const id = provider === "google" ? r.id.replace(/^models\//, "") : r.id;
    if (!id || seen.has(id)) continue;
    const c = classifyModel(provider, id, r.line);
    if (c === "exclude") continue;
    seen.add(id);
    const line = provider === "anthropic" ? (r.line ?? c.tier) : undefined;
    out.push({
      id,
      name: r.name || id,
      line: line ?? undefined,
      note: line ? LINE_NOTES[line] : undefined,
      featured: false,
      efforts: r.efforts,
      tier: c.tier,
      created: created(r.created),
    });
  }
  // newest first by release time; without one, by id
  if (!opts.keepOrder) out.sort((a, b) => (a.created !== undefined || b.created !== undefined ? (b.created ?? -1) - (a.created ?? -1) : a.id.localeCompare(b.id)));
  const keys = new Set<string>();
  const newest = new Set(tiersIn(out).map((t) => resolveTier(out, t)?.id));
  for (const m of out) {
    const key = m.tier ?? m.line ?? m.id;
    m.featured = m.tier !== undefined ? newest.has(m.id) : !keys.has(key);
    keys.add(key);
  }
  return out;
}

const TIER_ORDER: Record<AiProvider, readonly string[]> = {
  anthropic: ["opus", "sonnet", "haiku", "fable", "mythos"],
  openai: ["astra", "sol", "terra", "luna", "gpt", "mini", "nano"],
  google: ["pro", "flash", "flash-lite"],
  xai: ["grok", "fast"],
  openrouter: [],
  custom: [],
};

function tiersIn(models: readonly AiModelChoice[]): string[] {
  return [...new Set(models.map((m) => m.tier).filter((t): t is string => t !== undefined))];
}

/** "Opus", "GPT", "Flash-Lite", "Grok fast". */
export function tierLabel(provider: AiProvider, tier: string): string {
  if (provider === "openai" && tier === "gpt") return "GPT";
  if (provider === "xai") return tier === "fast" ? "Grok fast" : "Grok";
  return tier
    .split("-")
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join("-");
}

/** The tiers a list offers, in each provider's usual order, with the model each resolves to now. */
export function tierChoices(provider: AiProvider, models: readonly AiModelChoice[]): AiTierChoice[] {
  const order = TIER_ORDER[provider];
  const rank = (t: string) => (order.includes(t) ? order.indexOf(t) : order.length);
  return tiersIn(models)
    .sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))
    .map((tier) => {
      const m = resolveTier(models, tier);
      return { tier, ref: tierRef(tier), label: tierLabel(provider, tier), model: m?.id, name: m?.name };
    });
}

/** What this version knows, for when a provider can't be asked. */
const BUILTIN_RAW: Record<AiProvider, RawModel[]> = {
  anthropic: [
    { id: "claude-opus-5-5", name: "Claude Opus 5.5", line: "opus" },
    { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", line: "sonnet" },
    { id: "claude-haiku-5-5", name: "Claude Haiku 5.5", line: "haiku" },
    { id: "claude-fable-5-2", name: "Claude Fable 5.2", line: "fable" },
  ],
  openai: [{ id: "gpt-6.2-sol" }, { id: "gpt-6.1-terra" }, { id: "gpt-6-luna" }, { id: "gpt-6.2-astra" }, { id: "gpt-5.5" }, { id: "gpt-5.4-mini" }, { id: "gpt-5.4-nano" }],
  google: [{ id: "gemini-2.5-pro" }, { id: "gemini-2.5-flash" }, { id: "gemini-2.5-flash-lite" }],
  xai: [{ id: "grok-4" }, { id: "grok-4-fast-reasoning" }],
  openrouter: [],
  custom: [],
};

export function builtinModels(provider: AiProvider): AiModelChoice[] {
  // the built-in list keeps its own order (newest family first), every model featured
  return normalizeModels(provider, BUILTIN_RAW[provider], { keepOrder: true }).map((m) => ({ ...m, featured: true }));
}

/** A model list as /api/ai/models returns it; the model in use stays visible. */
export function modelList(provider: AiProvider, models: AiModelChoice[], source: AiModelList["source"], error: string | undefined, fetchedAt: number | undefined, current?: string): AiModelList {
  const shown = current ? models.map((m) => (m.id === current ? { ...m, featured: true } : m)) : models;
  return { provider, models: shown, source, error, fetchedAt, tiers: HAS_TIERS[provider] ? tierChoices(provider, models) : [] };
}

export type ModelFetcher = (s: AiSettings) => Promise<AiModelChoice[]>;

export interface TierChange {
  provider: AiProvider;
  tier: string;
  from: string;
  to: string;
  /** "Claude Opus 5.6" */
  name: string;
  label: string;
}

export interface ModelCacheOptions {
  store: Store;
  fetch: ModelFetcher;
  /** plain-words error for a failed fetch (never echoing a key) */
  plainError: (e: unknown) => string;
  now?: () => number;
}

export const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/** Each provider's model list in the database, with when it was fetched. */
export class ModelCache {
  /** a followed tier now resolves to a different model (tests, main.ts: log + notify) */
  onTierChange: ((c: TierChange) => void) | undefined;
  private readonly now: () => number;
  private inflight = new Map<AiProvider, Promise<AiModelList>>();
  private timer: NodeJS.Timeout | undefined;
  private followed: () => { provider: AiProvider; tier: string }[] = () => [];

  constructor(private readonly o: ModelCacheOptions) {
    this.now = o.now ?? Date.now;
    o.store.db.exec("CREATE TABLE IF NOT EXISTS ai_models (provider TEXT PRIMARY KEY, fetched_at INTEGER NOT NULL, models TEXT NOT NULL)");
  }

  cached(provider: AiProvider): { models: AiModelChoice[]; fetchedAt: number } | undefined {
    const r = this.o.store.db.prepare("SELECT fetched_at, models FROM ai_models WHERE provider = ?").get(provider) as { fetched_at: number; models: string } | undefined;
    if (!r) return undefined;
    try {
      return { models: JSON.parse(r.models) as AiModelChoice[], fetchedAt: r.fetched_at };
    } catch {
      return undefined;
    }
  }

  /** The cached list, else the built-in one. */
  models(provider: AiProvider): AiModelChoice[] {
    const c = this.cached(provider);
    return c && c.models.length ? c.models : builtinModels(provider);
  }

  /** The model id a setting runs with (tier refs resolved through the cache). */
  resolve(provider: AiProvider, model: string | undefined): string | undefined {
    return resolveModelIn(this.models(provider), model) ?? (tierOf(model) ? resolveModelIn(builtinModels(provider), model) : undefined);
  }

  /**
   * The provider's models: the cache when younger than `maxAgeMs`, else asked again. `cache: false`
   * (a draft address in Settings) asks without storing. Failures fall back to the cache, then built-in.
   */
  async list(s: AiSettings, opts: { maxAgeMs?: number; force?: boolean; cache?: boolean } = {}): Promise<AiModelList> {
    const p = s.provider;
    if (opts.cache === false) {
      try {
        return modelList(p, await this.o.fetch(s), "provider", undefined, this.now(), s.model);
      } catch (e) {
        return modelList(p, builtinModels(p), "builtin", this.o.plainError(e), undefined, s.model);
      }
    }
    const c = this.cached(p);
    if (c && !opts.force && this.now() - c.fetchedAt < (opts.maxAgeMs ?? HOUR_MS)) return modelList(p, c.models, "cache", undefined, c.fetchedAt, s.model);
    return this.refresh(s);
  }

  /** Ask the provider now and store the list (one request per provider at a time). */
  refresh(s: AiSettings): Promise<AiModelList> {
    const p = s.provider;
    const running = this.inflight.get(p);
    if (running) return running;
    const run = (async () => {
      try {
        const models = await this.o.fetch(s);
        const at = this.now();
        this.o.store.db
          .prepare("INSERT INTO ai_models (provider, fetched_at, models) VALUES (?, ?, ?) ON CONFLICT(provider) DO UPDATE SET fetched_at = excluded.fetched_at, models = excluded.models")
          .run(p, at, JSON.stringify(models));
        this.checkFollowed(p);
        return modelList(p, models, "provider", undefined, at, s.model);
      } catch (e) {
        const error = this.o.plainError(e);
        const c = this.cached(p);
        return c ? modelList(p, c.models, "cache", error, c.fetchedAt, s.model) : modelList(p, builtinModels(p), "builtin", error, undefined, s.model);
      } finally {
        this.inflight.delete(p);
      }
    })();
    this.inflight.set(p, run);
    return run;
  }

  /**
   * Note what each followed tier resolves to; when one moves to a different model, say so once.
   * The first time a tier is seen it's only recorded.
   */
  checkFollowed(provider?: AiProvider): void {
    for (const f of this.followed()) {
      if (provider !== undefined && f.provider !== provider) continue;
      const now = this.resolve(f.provider, tierRef(f.tier));
      if (now === undefined) continue;
      const key = `ai.tier.${f.provider}.${f.tier}`;
      const before = this.o.store.getState<string>(key);
      if (before === now) continue;
      this.o.store.setState(key, now);
      if (before === undefined) continue;
      const name = this.models(f.provider).find((m) => m.id === now)?.name ?? now;
      this.onTierChange?.({ provider: f.provider, tier: f.tier, from: before, to: now, name, label: tierLabel(f.provider, f.tier) });
    }
  }

  /** Refresh the providers that are set up now and every 24 h; `followed` lists the tiers in use. */
  start(targets: () => AiSettings[], followed: () => { provider: AiProvider; tier: string }[]): void {
    this.followed = followed;
    this.checkFollowed();
    const all = async () => {
      for (const s of targets()) {
        const r = await this.refresh(s);
        if (r.error) this.o.store.log("server", "ai.models_refresh_failed", { provider: s.provider, error: r.error });
      }
    };
    void all();
    this.timer = setInterval(() => void all(), DAY_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }
}
