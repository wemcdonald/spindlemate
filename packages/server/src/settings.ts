import type { HomedRecord } from "./driver.js";
import type Database from "better-sqlite3";
import {
  AI_EFFORTS,
  AI_PROVIDERS,
  AI_SUBSCRIPTION_CLI,
  AI_TIER_PREFIX,
  DEFAULT_SAFETY_CONFIG,
  type AiAccess,
  type AiEffort,
  type AiKeySource,
  type AiProvider,
  type AiProviderPublic,
  type AiProviderSettings,
  type AiSettings,
  type AiSubscriptionCli,
  type AiSubscriptionStatus,
  type ApprovalMode,
  type CameraSettings,
  type FeatureSettings,
  type ConfirmCategory,
  type PublicSettings,
  type SafetyConfig,
  type TrustKnob,
} from "@spindlemate/protocol";
import { builtinResolver, DEFAULT_BASE_URLS, ENV_KEYS, type ModelResolver } from "./copilot/factory.js";
import { DEFAULT_MODELS, HAS_TIERS } from "./copilot/models.js";

export interface AuthSettings {
  /** `scrypt$<salt hex>$<hash hex>`; undefined = no password, auth disabled. */
  passwordHash: string | undefined;
}

export interface McpToken {
  id: string;
  name: string;
  /** sha256 hex of the token */
  hash: string;
  createdAt: number;
}

export interface SettingsMap {
  safety: SafetyConfig;
  approvalMode: ApprovalMode;
  ai: AiSettings;
  auth: AuthSettings;
  mcpTokens: McpToken[];
  camera: CameraSettings;
  /** Last observed homing (driver-owned; see DriverOptions.homedMemory). */
  homed: HomedRecord | undefined;
  features: FeatureSettings;
}
export type SettingKey = keyof SettingsMap;

/** Keys writable through `PUT /api/settings/:key`. `auth` and `mcpTokens` have their own endpoints. */
export const WRITABLE_KEYS = ["safety", "approvalMode", "ai", "camera", "features"] as const;
export type WritableKey = (typeof WRITABLE_KEYS)[number];

export const DEFAULT_AI: AiSettings = { provider: "anthropic", providers: {} };

const DEFAULTS: { [K in SettingKey]: () => SettingsMap[K] } = {
  safety: () => structuredClone(DEFAULT_SAFETY_CONFIG),
  approvalMode: () => "plan_with_checkpoints",
  ai: () => ({ provider: DEFAULT_AI.provider, providers: {} }),
  auth: () => ({ passwordHash: undefined }),
  mcpTokens: () => [],
  camera: () => ({ source: "z1" }),
  homed: () => undefined,
  features: () => ({ suggestions: true, neverSuggest: [], aiMarksSteps: false, showGcode: false, aiCodes: true, codePush: "controller", codeNetwork: true, codeAsk: "never" }),
};

export class ValidationError extends Error {}

const CONFIRM_CATEGORIES: readonly ConfirmCategory[] = [
  "z_down",
  "xy_below_clearance",
  "probe",
  "spindle",
  "laser",
  "offset_write",
  "job_start",
  "homing",
  "tool_change",
  "raw",
  "unknown",
];
const APPROVAL_MODES: readonly ApprovalMode[] = ["per_step", "plan_with_checkpoints", "plan_and_chain"];

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
function num(v: unknown, name: string): number {
  if (typeof v !== "number" || !Number.isFinite(v)) throw new ValidationError(`${name} must be a finite number`);
  return v;
}
function vec(v: unknown, name: string): { x: number; y: number; z: number } {
  if (!isObj(v)) throw new ValidationError(`${name} must be an object {x,y,z}`);
  return { x: num(v["x"], `${name}.x`), y: num(v["y"], `${name}.y`), z: num(v["z"], `${name}.z`) };
}
function optStr(v: unknown, name: string): string | undefined {
  if (v === undefined || v === null || v === "") return undefined;
  if (typeof v !== "string") throw new ValidationError(`${name} must be a string`);
  return v.trim() || undefined;
}

export function validateSafety(v: unknown): SafetyConfig {
  if (!isObj(v)) throw new ValidationError("safety must be an object");
  const clearanceTolerance = num(v["clearanceTolerance"], "clearanceTolerance");
  const positionTolerance = num(v["positionTolerance"], "positionTolerance");
  if (clearanceTolerance < 0) throw new ValidationError("clearanceTolerance must be >= 0");
  if (positionTolerance <= 0) throw new ValidationError("positionTolerance must be > 0");
  const travel = v["travel"];
  if (!isObj(travel)) throw new ValidationError("travel must be an object {min,max}");
  const min = vec(travel["min"], "travel.min");
  const max = vec(travel["max"], "travel.max");
  for (const a of ["x", "y", "z"] as const) {
    if (min[a] > max[a]) throw new ValidationError(`travel.min.${a} must be <= travel.max.${a}`);
  }
  const confirmIn = v["confirm"];
  if (!isObj(confirmIn)) throw new ValidationError("confirm must be an object");
  const confirm: Partial<Record<ConfirmCategory, boolean>> = {};
  for (const [k, val] of Object.entries(confirmIn)) {
    if (!(CONFIRM_CATEGORIES as readonly string[]).includes(k)) throw new ValidationError(`confirm.${k} is not a toggleable category`);
    if (typeof val !== "boolean") throw new ValidationError(`confirm.${k} must be a boolean`);
    confirm[k as ConfirmCategory] = val;
  }
  const dl = v["denylist"];
  if (!Array.isArray(dl) || dl.some((x) => typeof x !== "string")) throw new ValidationError("denylist must be an array of strings");
  const denylist = [...new Set((dl as string[]).map((x) => x.trim()).filter(Boolean))];
  const clearanceZ = num(v["clearanceZ"], "clearanceZ");
  if (clearanceZ < min.z || clearanceZ > max.z) throw new ValidationError("clearanceZ must be within the Z travel");
  const rpc = v["requireProbeCheck"];
  if (rpc !== undefined && typeof rpc !== "boolean") throw new ValidationError("requireProbeCheck must be a boolean");
  const rep = v["repeats"];
  if (rep !== undefined && rep !== "ask" && rep !== "fewer_stops" && rep !== "run_when_asked") throw new ValidationError("repeats must be ask, fewer_stops or run_when_asked");
  const uks = v["useKnownSurfaces"];
  if (uks !== undefined && typeof uks !== "boolean") throw new ValidationError("useKnownSurfaces must be a boolean");
  const knobs: Partial<Record<TrustKnob, number>> = {};
  for (const [k, max] of TRUST_LIMITS) {
    const x = v[k];
    if (x === undefined) continue;
    const n = num(x, k);
    if (n < 0 || n > max) throw new ValidationError(`${k} must be from 0 to ${max}`);
    knobs[k] = n;
  }
  return {
    clearanceZ,
    clearanceTolerance,
    travel: { min, max },
    confirm,
    denylist,
    positionTolerance,
    ...(rpc === false ? { requireProbeCheck: false } : {}),
    ...(uks === false ? { useKnownSurfaces: false } : {}),
    ...(rep === "ask" || rep === "run_when_asked" ? { repeats: rep } : {}),
    ...knobs,
  };
}

/** The known-surface / A-rotation knobs and their largest allowed values. */
const TRUST_LIMITS: readonly [TrustKnob, number][] = [
  ["surfaceRadius", 20],
  ["surfaceClearance", 50],
  ["probeOvertravel", 20],
  ["surfaceTtlMs", 24 * 3_600_000],
  ["rotaryClearance", 100],
  ["rotaryMinRadius", 200],
];

/** Fields the Settings page may not send yet: a body without them keeps the stored values. */
const KEPT_IF_MISSING = ["useKnownSurfaces", ...TRUST_LIMITS.map(([k]) => k)] as const;

export function validateApprovalMode(v: unknown): ApprovalMode {
  if (typeof v !== "string" || !(APPROVAL_MODES as readonly string[]).includes(v)) {
    throw new ValidationError(`approvalMode must be one of ${APPROVAL_MODES.join(", ")}`);
  }
  return v as ApprovalMode;
}

export function validateCamera(v: unknown): CameraSettings {
  if (!isObj(v)) throw new ValidationError("camera must be an object");
  if (v["source"] !== "z1") throw new ValidationError('camera.source must be "z1"');
  return { source: "z1" };
}

const isProvider = (v: unknown): v is AiProvider => typeof v === "string" && (AI_PROVIDERS as readonly string[]).includes(v);

function httpUrl(v: unknown, name: string): string | undefined {
  const u = optStr(v, name);
  if (u === undefined) return undefined;
  try {
    const url = new URL(u);
    if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("protocol");
  } catch {
    throw new ValidationError(`${name} must be an http(s) URL`);
  }
  return u;
}

/** Drops undefined fields, so stored entries stay small and compare cleanly. */
function entry(e: AiProviderSettings): AiProviderSettings {
  return Object.fromEntries(Object.entries(e).filter(([, v]) => v !== undefined)) as unknown as AiProviderSettings;
}

/**
 * Stored AI settings, migrated from the old flat shape (one provider's fields at the top level).
 * The old fields belong to the old provider. Old "openai" with another server's address becomes
 * "custom", or "openrouter" for openrouter.ai.
 */
export function migrateAi(raw: unknown): AiSettings {
  if (!isObj(raw)) return { provider: DEFAULT_AI.provider, providers: {} };
  if (isObj(raw["providers"])) {
    const providers: AiSettings["providers"] = {};
    for (const [k, v] of Object.entries(raw["providers"])) if (isProvider(k) && isObj(v)) providers[k] = entry({ ...(v as unknown as AiProviderSettings), model: typeof v["model"] === "string" ? v["model"] : "" });
    return { provider: isProvider(raw["provider"]) ? raw["provider"] : DEFAULT_AI.provider, providers };
  }
  const old = raw["provider"] === "openai" ? "openai" : "anthropic";
  let provider: AiProvider = old;
  let baseUrl = typeof raw["baseUrl"] === "string" && raw["baseUrl"] !== "" ? raw["baseUrl"] : undefined;
  if (old === "openai" && baseUrl !== undefined) {
    let host = "";
    try {
      host = new URL(baseUrl).hostname;
    } catch {
      /* not a URL: kept as a custom address */
    }
    if (host === "openrouter.ai" || host.endsWith(".openrouter.ai")) {
      provider = "openrouter";
      if (baseUrl.replace(/\/+$/, "") === DEFAULT_BASE_URLS.openrouter) baseUrl = undefined;
    } else if (host !== "api.openai.com") provider = "custom";
    else baseUrl = undefined;
  }
  const str = (k: string) => (typeof raw[k] === "string" && raw[k] !== "" ? (raw[k] as string) : undefined);
  const effort = str("effort");
  const e = entry({
    model: str("model") ?? "",
    apiKey: str("apiKey"),
    baseUrl,
    effort: effort !== undefined && (AI_EFFORTS as readonly string[]).includes(effort) ? (effort as AiEffort) : undefined,
    maxTokens: typeof raw["maxTokens"] === "number" ? raw["maxTokens"] : undefined,
    fallbacks: typeof raw["fallbacks"] === "boolean" ? raw["fallbacks"] : undefined,
  });
  return { provider, providers: { [provider]: e } };
}

/** A provider's stored settings, or its defaults. */
export function providerEntry(ai: AiSettings, p: AiProvider): AiProviderSettings {
  return ai.providers[p] ?? { model: DEFAULT_MODELS[p] };
}

/**
 * Validates one provider's input (`AiSettingsInput`) and merges it into that provider's entry; the
 * other providers keep theirs. `apiKey`: omit = keep, "" = clear. The provider becomes the active
 * one unless `activate: false`.
 */
export function validateAi(v: unknown, current: AiSettings): AiSettings {
  if (!isObj(v)) throw new ValidationError("ai must be an object");
  const provider = v["provider"];
  if (!isProvider(provider)) throw new ValidationError(`provider must be one of ${AI_PROVIDERS.join(", ")}`);
  const cur = providerEntry(current, provider);
  let model = cur.model;
  if (v["model"] !== undefined) {
    if (typeof v["model"] !== "string") throw new ValidationError("model must be a string");
    model = v["model"].trim();
  }
  if (model.startsWith(AI_TIER_PREFIX)) {
    if (!HAS_TIERS[provider]) throw new ValidationError(`${provider} has no tiers to follow: pick a model`);
    if (!/^[a-z0-9][a-z0-9.-]*$/.test(model.slice(AI_TIER_PREFIX.length))) throw new ValidationError("model: a tier is written tier:<name>");
  }
  let baseUrl = cur.baseUrl;
  if (v["baseUrl"] !== undefined) baseUrl = httpUrl(v["baseUrl"], "baseUrl"); // "" or null: the provider's own
  if (provider === "custom" && baseUrl === undefined && (v["activate"] ?? true) !== false) throw new ValidationError("baseUrl: a custom provider needs its server address");
  let apiKey = cur.apiKey;
  if (v["apiKey"] !== undefined) {
    if (typeof v["apiKey"] !== "string") throw new ValidationError("apiKey must be a string");
    apiKey = v["apiKey"].trim() || undefined; // "" clears
  }
  let effort = cur.effort;
  if (v["effort"] === null) effort = undefined;
  else if (v["effort"] !== undefined) {
    if (typeof v["effort"] !== "string" || !(AI_EFFORTS as readonly string[]).includes(v["effort"])) throw new ValidationError(`effort must be one of ${AI_EFFORTS.join(", ")}`);
    effort = v["effort"] as AiEffort;
  }
  let fallbacks = cur.fallbacks;
  if (v["fallbacks"] !== undefined) {
    if (typeof v["fallbacks"] !== "boolean") throw new ValidationError("fallbacks must be true or false");
    fallbacks = v["fallbacks"];
  }
  let maxTokens = cur.maxTokens;
  if (v["maxTokens"] === null) maxTokens = undefined;
  else if (v["maxTokens"] !== undefined) {
    const n = v["maxTokens"];
    if (typeof n !== "number" || !Number.isInteger(n) || n < 1024 || n > 128_000) throw new ValidationError("maxTokens must be a whole number from 1024 to 128000");
    maxTokens = n;
  }
  let access = cur.access;
  if (v["access"] !== undefined) {
    if (v["access"] !== "key" && v["access"] !== "subscription") throw new ValidationError("access must be key or subscription");
    if (v["access"] === "subscription" && !AI_SUBSCRIPTION_CLI[provider]) throw new ValidationError(`${provider} has no subscription option: use an API key`);
    access = v["access"] === "subscription" ? "subscription" : undefined; // "key" is the default: not stored
  }
  const activate = v["activate"];
  if (activate !== undefined && typeof activate !== "boolean") throw new ValidationError("activate must be true or false");
  return {
    provider: activate === false ? current.provider : provider,
    providers: { ...current.providers, [provider]: entry({ access, model, apiKey, baseUrl, effort, fallbacks, maxTokens }) },
  };
}

/** "subscription" only for a provider that has one (Anthropic, OpenAI); else "key". */
export function accessOf(provider: AiProvider, e: Pick<AiProviderSettings, "access"> | undefined): AiAccess {
  return e?.access === "subscription" && AI_SUBSCRIPTION_CLI[provider] ? "subscription" : "key";
}

/** Where a provider's key comes from, and which variable (never the key itself). */
export function keySource(provider: AiProvider, e: Pick<AiProviderSettings, "apiKey"> | undefined, env: NodeJS.ProcessEnv = process.env): { keySource: AiKeySource; envKey: string | undefined } {
  if (e?.apiKey !== undefined) return { keySource: "stored", envKey: undefined };
  const name = ENV_KEYS[provider].find((k) => (env[k] ?? "") !== "");
  return name ? { keySource: "env", envKey: name } : { keySource: "none", envKey: undefined };
}

/** The thinking level used when Settings leaves it unset: AI_EFFORT, else medium. */
export function effortDefault(env: NodeJS.ProcessEnv = process.env): AiEffort {
  const e = env["AI_EFFORT"];
  return e !== undefined && (AI_EFFORTS as readonly string[]).includes(e) ? (e as AiEffort) : "medium";
}

/** Typed key/value settings (JSON values) on the Store's SQLite db. */
export class Settings {
  /** Resolves tier refs for the browser view; main.ts and app.ts point it at the model cache. */
  resolveModel: ModelResolver = builtinResolver;
  /** A subscription CLI's cached status for the browser view (app.ts points it at SubscriptionStatus). */
  subscriptionStatus: (cli: AiSubscriptionCli) => AiSubscriptionStatus | undefined = () => undefined;

  constructor(private readonly db: Database.Database) {
    db.exec("CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  }

  get<K extends SettingKey>(key: K): SettingsMap[K] {
    const row = this.db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | undefined;
    const def = DEFAULTS[key]();
    if (!row) return def;
    try {
      const parsed = JSON.parse(row.value) as unknown;
      if (key === "ai") return migrateAi(parsed) as SettingsMap[K];
      // Merge objects over defaults so fields added later get defaults. Arrays are taken as stored.
      if (isObj(def) && isObj(parsed)) return { ...(def as object), ...parsed } as unknown as SettingsMap[K];
      return parsed as SettingsMap[K];
    } catch {
      return def;
    }
  }

  set<K extends SettingKey>(key: K, value: SettingsMap[K]): void {
    if (value === undefined) {
      this.db.prepare("DELETE FROM settings WHERE key = ?").run(key);
      return;
    }
    this.db
      .prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(key, JSON.stringify(value));
  }

  /** Validate and store a browser-supplied value. Throws ValidationError. */
  put(key: WritableKey, body: unknown): void {
    switch (key) {
      case "safety": {
        const next = validateSafety(body);
        const cur = this.get("safety");
        const kept: Partial<SafetyConfig> = {};
        // (only values Will changed: the defaults fill in on read, and may improve later)
        for (const k of KEPT_IF_MISSING) {
          if (isObj(body) && body[k] === undefined && cur[k] !== undefined && cur[k] !== DEFAULT_SAFETY_CONFIG[k]) Object.assign(kept, { [k]: cur[k] });
        }
        this.set("safety", { ...next, ...kept });
        return;
      }
      case "approvalMode":
        this.set("approvalMode", validateApprovalMode(isObj(body) ? body["value"] : body));
        return;
      case "ai":
        this.set("ai", validateAi(body, this.get("ai")));
        return;
      case "camera":
        this.set("camera", validateCamera(body));
        return;
      case "features":
        this.set("features", validateFeatures(body));
        return;
    }
  }

  /** Browser-safe view: no API key, no hashes. */
  publicView(env: NodeJS.ProcessEnv = process.env): PublicSettings {
    const ai = this.get("ai");
    const fallbacksDefault = env["AI_FALLBACKS"] !== "0";
    const providers = Object.fromEntries(
      AI_PROVIDERS.map((p): [AiProvider, AiProviderPublic] => {
        const stored = ai.providers[p];
        const e = providerEntry(ai, p);
        const ks = keySource(p, e, env);
        const cli = AI_SUBSCRIPTION_CLI[p];
        return [p, { configured: stored !== undefined || ks.keySource !== "none", hasKey: e.apiKey !== undefined, ...ks, model: e.model, resolvedModel: this.resolveModel(p, e.model), effort: e.effort, baseUrl: e.baseUrl, maxTokens: e.maxTokens, fallbacks: e.fallbacks ?? fallbacksDefault, access: accessOf(p, e), subscription: cli ? this.subscriptionStatus(cli) : undefined }];
      }),
    ) as Record<AiProvider, AiProviderPublic>;
    const active = providerEntry(ai, ai.provider);
    return {
      safety: this.get("safety"),
      approvalMode: this.get("approvalMode"),
      ai: {
        provider: ai.provider,
        model: active.model,
        resolvedModel: providers[ai.provider].resolvedModel,
        baseUrl: active.baseUrl,
        hasApiKey: active.apiKey !== undefined,
        ...keySource(ai.provider, active, env),
        effort: active.effort,
        effortDefault: effortDefault(env),
        fallbacks: active.fallbacks ?? fallbacksDefault,
        maxTokens: active.maxTokens,
        access: accessOf(ai.provider, active),
        providers,
      },
      auth: { hasPassword: this.get("auth").passwordHash !== undefined },
      mcpTokens: this.get("mcpTokens").map((t) => ({ id: t.id, name: t.name, createdAt: t.createdAt })),
      camera: this.get("camera"),
      features: this.get("features"),
    };
  }
}

function validateFeatures(v: unknown): FeatureSettings {
  if (!isObj(v)) throw new ValidationError("features must be an object");
  const suggestions = v["suggestions"];
  const never = v["neverSuggest"];
  if (typeof suggestions !== "boolean") throw new ValidationError("features.suggestions must be true or false");
  if (!Array.isArray(never) || !never.every((x) => typeof x === "string")) throw new ValidationError("features.neverSuggest must be a list of strings");
  const marks = v["aiMarksSteps"] ?? false;
  if (typeof marks !== "boolean") throw new ValidationError("features.aiMarksSteps must be true or false");
  const showGcode = v["showGcode"] ?? false;
  if (typeof showGcode !== "boolean") throw new ValidationError("features.showGcode must be true or false");
  const aiCodes = v["aiCodes"] ?? true;
  if (typeof aiCodes !== "boolean") throw new ValidationError("features.aiCodes must be true or false");
  const codePush = v["codePush"] ?? "controller";
  if (codePush !== "off" && codePush !== "controller" && codePush !== "upstream") throw new ValidationError("features.codePush must be off, controller or upstream");
  const codeNetwork = v["codeNetwork"] ?? true;
  if (typeof codeNetwork !== "boolean") throw new ValidationError("features.codeNetwork must be true or false");
  // "unlisted" was the first name of "changed" (2026-12-09)
  const codeAsk = v["codeAsk"] === "unlisted" ? "changed" : (v["codeAsk"] ?? "never");
  if (codeAsk !== "never" && codeAsk !== "changed" && codeAsk !== "always") throw new ValidationError("features.codeAsk must be never, changed or always");
  return { suggestions, neverSuggest: never as string[], aiMarksSteps: marks, showGcode, aiCodes, codePush, codeNetwork, codeAsk };
}
