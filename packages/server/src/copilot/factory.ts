import { AI_EFFORTS, AI_PROVIDERS, AI_SUBSCRIPTION_CLI, type AiEffort, type AiProvider, type AiSettings as StoredAi } from "@spindlemate/protocol";
import { AnthropicProvider } from "./anthropic.js";
import { defaultCliDeps, type CliDeps } from "./cli/base.js";
import { ClaudeCodeProvider } from "./cli/claudeCode.js";
import { CodexProvider } from "./cli/codex.js";
import { builtinModels, DEFAULT_MODELS, resolveModelIn } from "./models.js";
import { OpenAICompatibleProvider } from "./openai.js";
import { OpenAIResponsesProvider } from "./openaiResponses.js";
import type { AiSettings, Provider } from "./provider.js";

/** The providers' own addresses; OpenAI's and Anthropic's are their SDKs' defaults. Custom has none. */
export const DEFAULT_BASE_URLS: Partial<Record<AiProvider, string>> = {
  google: "https://generativelanguage.googleapis.com/v1beta/openai/",
  xai: "https://api.x.ai/v1",
  openrouter: "https://openrouter.ai/api/v1",
};

/** Environment variables a provider's key can come from, in the order they're used. */
export const ENV_KEYS: Record<AiProvider, readonly string[]> = {
  anthropic: ["AI_API_KEY", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"],
  openai: ["OPENAI_API_KEY"],
  google: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
  xai: ["XAI_API_KEY"],
  openrouter: ["OPENROUTER_API_KEY"],
  custom: [],
};

/** Build a provider from settings. Anthropic is the default; keys stay server-side. */
export function createProvider(s: AiSettings, cli: CliDeps = defaultCliDeps()): Provider {
  if (s.access === "subscription" && AI_SUBSCRIPTION_CLI[s.provider]) {
    // the CLI keeps its own context (and compacts it itself): no compaction from us
    const o = { model: s.model, effort: s.effort, deps: cli };
    return s.provider === "anthropic" ? new ClaudeCodeProvider(o) : new CodexProvider(o);
  }
  switch (s.provider) {
    case "anthropic":
      return new AnthropicProvider({ model: s.model, apiKey: s.apiKey, baseUrl: s.baseUrl, effort: s.effort, fallbacks: s.fallbacks, maxTokens: s.maxTokens });
    case "openai":
      if (!s.model) throw new Error("Pick a model for OpenAI in Settings → Copilot");
      return new OpenAIResponsesProvider({ model: s.model, apiKey: s.apiKey, baseUrl: s.baseUrl, effort: s.effort, maxTokens: s.maxTokens });
    default: {
      if (!s.model) throw new Error("Pick a model in Settings → Copilot");
      const baseUrl = s.baseUrl ?? DEFAULT_BASE_URLS[s.provider];
      if (!baseUrl) throw new Error("Set the server address for the custom provider in Settings → Copilot");
      return new OpenAICompatibleProvider({ flavor: s.provider, model: s.model, baseUrl, apiKey: s.apiKey, maxTokens: s.maxTokens, effort: s.effort });
    }
  }
}

/** Caches the provider until the settings change. */
export function providerFromSettings(get: () => AiSettings, cli?: CliDeps): () => Provider {
  let key: string | undefined;
  let cached: Provider | undefined;
  return () => {
    const s = get();
    const k = JSON.stringify(s);
    if (!cached || k !== key) {
      cached = createProvider(s, cli);
      key = k;
    }
    return cached;
  };
}

const isProvider = (v: string | undefined): v is AiProvider => v !== undefined && (AI_PROVIDERS as readonly string[]).includes(v);

/**
 * AI settings from the environment for one provider (default: AI_PROVIDER, else Anthropic).
 * AI_MODEL, AI_BASE_URL and AI_API_KEY belong to AI_PROVIDER; AI_EFFORT and AI_FALLBACKS to all.
 */
export function aiSettingsFromEnv(env: NodeJS.ProcessEnv = process.env, provider?: AiProvider): AiSettings {
  const envProvider: AiProvider = isProvider(env["AI_PROVIDER"]) ? env["AI_PROVIDER"] : "anthropic";
  const p = provider ?? envProvider;
  const mine = p === envProvider;
  const effort = env["AI_EFFORT"];
  // Anthropic: undefined lets the SDK resolve ANTHROPIC_API_KEY / auth token / profile itself.
  const keyVars = p === "anthropic" ? ["AI_API_KEY"] : [...(mine ? ["AI_API_KEY"] : []), ...ENV_KEYS[p]];
  return {
    provider: p,
    model: (mine && env["AI_MODEL"]) || undefined,
    baseUrl: (mine && env["AI_BASE_URL"]) || undefined,
    apiKey: keyVars.map((k) => env[k]).find((v) => v !== undefined && v !== "") || undefined,
    ...(effort !== undefined && (AI_EFFORTS as readonly string[]).includes(effort) ? { effort: effort as AiEffort } : {}),
    fallbacks: env["AI_FALLBACKS"] !== "0",
  };
}

/** Resolves a stored model (an id or a tier ref) to the id it runs with. */
export type ModelResolver = (provider: AiProvider, model: string | undefined) => string | undefined;
export const builtinResolver: ModelResolver = (p, m) => resolveModelIn(builtinModels(p), m);

/**
 * The settings the copilot runs with: what's stored in Settings for the active provider wins; the
 * environment (AI_*) fills what's left unset; a tier ref resolves to the newest model in it.
 */
export function effectiveAiSettings(s: StoredAi, env: NodeJS.ProcessEnv = process.env, resolve: ModelResolver = builtinResolver): AiSettings {
  return effectiveFor(s, s.provider, env, resolve);
}

/** The same for any provider, active or not (Settings: model lists, connection tests). */
export function effectiveFor(s: StoredAi, provider: AiProvider, env: NodeJS.ProcessEnv = process.env, resolve: ModelResolver = builtinResolver): AiSettings {
  const e = s.providers[provider];
  const fromEnv = aiSettingsFromEnv(env, provider);
  const model = e?.model || fromEnv.model || DEFAULT_MODELS[provider];
  return {
    ...fromEnv,
    provider,
    ...(e?.access === "subscription" && AI_SUBSCRIPTION_CLI[provider] ? { access: "subscription" as const } : {}),
    model: resolve(provider, model) ?? (model.startsWith("tier:") ? undefined : model || undefined),
    baseUrl: e?.baseUrl ?? fromEnv.baseUrl,
    apiKey: e?.apiKey ?? fromEnv.apiKey,
    ...(e?.effort !== undefined ? { effort: e.effort } : {}),
    ...(e?.fallbacks !== undefined ? { fallbacks: e.fallbacks } : {}),
    ...(e?.maxTokens !== undefined ? { maxTokens: e.maxTokens } : {}),
  };
}
