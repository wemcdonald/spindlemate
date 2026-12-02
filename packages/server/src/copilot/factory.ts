import { AnthropicProvider } from "./anthropic.js";
import { OpenAICompatibleProvider } from "./openai.js";
import type { AiSettings as StoredAi } from "@mc/protocol";
import type { AiSettings, Provider } from "./provider.js";

/** Build a provider from settings. Anthropic is the default; keys stay server-side. */
export function createProvider(s: AiSettings): Provider {
  if (s.provider === "openai") {
    if (!s.model) throw new Error("Set a model for the OpenAI-compatible provider in AI settings");
    return new OpenAICompatibleProvider({ model: s.model, baseUrl: s.baseUrl, apiKey: s.apiKey, maxTokens: s.maxTokens });
  }
  return new AnthropicProvider({ model: s.model, apiKey: s.apiKey, baseUrl: s.baseUrl, effort: s.effort, fallbacks: s.fallbacks, maxTokens: s.maxTokens });
}

/** Caches the provider until the settings change. */
export function providerFromSettings(get: () => AiSettings): () => Provider {
  let key: string | undefined;
  let cached: Provider | undefined;
  return () => {
    const s = get();
    const k = JSON.stringify(s);
    if (!cached || k !== key) {
      cached = createProvider(s);
      key = k;
    }
    return cached;
  };
}

/** AI settings from the environment, until settings.ts lands. */
export function aiSettingsFromEnv(env: NodeJS.ProcessEnv = process.env): AiSettings {
  const provider = env["AI_PROVIDER"] === "openai" ? "openai" : "anthropic";
  const effort = env["AI_EFFORT"];
  return {
    provider,
    model: env["AI_MODEL"] || undefined,
    baseUrl: env["AI_BASE_URL"] || undefined,
    // Anthropic: undefined lets the SDK resolve ANTHROPIC_API_KEY / auth token / profile itself.
    apiKey: (provider === "openai" ? env["OPENAI_API_KEY"] : env["AI_API_KEY"]) || undefined,
    ...(effort === "low" || effort === "medium" || effort === "high" || effort === "xhigh" || effort === "max" ? { effort } : {}),
    fallbacks: env["AI_FALLBACKS"] !== "0",
  };
}

/**
 * The settings the copilot runs with: what's stored in Settings wins; the environment (AI_*)
 * fills what's left unset.
 */
export function effectiveAiSettings(s: StoredAi, env: NodeJS.ProcessEnv = process.env): AiSettings {
  const e = aiSettingsFromEnv(env);
  const fromEnv = s.provider === e.provider ? e : aiSettingsFromEnv({ ...env, AI_PROVIDER: s.provider });
  return {
    ...fromEnv,
    provider: s.provider,
    model: s.model || fromEnv.model,
    baseUrl: s.baseUrl ?? fromEnv.baseUrl,
    apiKey: s.apiKey ?? fromEnv.apiKey,
    ...(s.effort !== undefined ? { effort: s.effort } : {}),
    ...(s.fallbacks !== undefined ? { fallbacks: s.fallbacks } : {}),
    ...(s.maxTokens !== undefined ? { maxTokens: s.maxTokens } : {}),
  };
}
