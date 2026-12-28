import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import { AI_EFFORTS, type AiEffort, type AiModelChoice, type AiModelList, type AiTestResult } from "@spindlemate/protocol";
import { DEFAULT_ANTHROPIC_MODEL } from "./anthropic.js";
import { createProvider, DEFAULT_BASE_URLS } from "./factory.js";
import { builtinModels, modelList, normalizeModels, type RawModel } from "./models.js";
import type { AiSettings, Provider } from "./provider.js";

/**
 * Settings → Copilot: the models a provider offers, and a one-request connection test. Keys stay
 * on the server; errors come back in plain words.
 */

export interface AdminDeps {
  /** tests: stand-ins for the SDK clients (`openai` serves every OpenAI-compatible provider) */
  anthropic?: (s: AiSettings) => Pick<Anthropic, "models">;
  openai?: (s: AiSettings) => Pick<OpenAI, "models">;
  provider?: (s: AiSettings) => Provider;
}

const anthropicClient = (s: AiSettings) => new Anthropic({ ...(s.apiKey !== undefined ? { apiKey: s.apiKey } : {}), ...(s.baseUrl !== undefined ? { baseURL: s.baseUrl } : {}) });
const openaiClient = (s: AiSettings) => {
  const baseURL = s.baseUrl ?? DEFAULT_BASE_URLS[s.provider];
  return new OpenAI({ apiKey: s.apiKey ?? "none", ...(baseURL !== undefined ? { baseURL } : {}) });
};

/** Provider errors in plain words (never echoing a key). */
export function plainAiError(e: unknown): string {
  const status = typeof e === "object" && e !== null && "status" in e ? (e as { status?: unknown }).status : undefined;
  const msg = e instanceof Error ? e.message : String(e);
  if (status === 401 || /api[_ -]?key|authentication|x-api-key|apiKey/i.test(msg)) return "The provider didn't accept the API key (or there isn't one).";
  if (status === 403) return "The key works but isn't allowed to do this.";
  if (status === 404) return "The provider doesn't know that model, or the server address is wrong.";
  if (status === 429) return "The provider is rate-limiting this key; try again in a minute.";
  if (typeof status === "number" && status >= 500) return `The provider had an error (${status}); try again.`;
  if (/ENOTFOUND|ECONNREFUSED|fetch failed|ETIMEDOUT|EAI_AGAIN|Connection error/i.test(msg)) return "Couldn't reach the provider. Check the network or the server address.";
  return msg.replace(/sk-[A-Za-z0-9_-]{8,}/g, "sk-…").slice(0, 300);
}

function efforts(caps: Anthropic.Models.ModelInfo["capabilities"]): AiEffort[] | undefined {
  const e = caps?.effort;
  if (!e) return undefined;
  if (!e.supported) return [];
  return AI_EFFORTS.filter((k) => e[k]?.supported === true);
}

/** Ask the provider for its models, normalized (chat models only, tiers, release times). Throws when it can't be asked. */
export async function fetchModels(s: AiSettings, deps: AdminDeps = {}): Promise<AiModelChoice[]> {
  if (s.provider === "anthropic") {
    const client = (deps.anthropic ?? anthropicClient)(s);
    const raw: RawModel[] = [];
    for await (const m of client.models.list({ limit: 100 })) {
      if (m.lifecycle !== "retired") raw.push({ id: m.id, name: m.display_name || m.id, line: m.line ?? undefined, created: m.created_at, efforts: efforts(m.capabilities) });
    }
    return normalizeModels("anthropic", raw);
  }
  if (s.provider === "custom" && s.baseUrl === undefined) throw new Error("Set the server address first.");
  // hosted providers need a key (env ones are already in s.apiKey): don't ask without one
  if (s.provider !== "custom" && s.apiKey === undefined) throw new Error("No API key yet");
  const client = (deps.openai ?? openaiClient)(s);
  const raw: RawModel[] = [];
  // OpenRouter lists hundreds of models: only those that take tools
  const opts = s.provider === "openrouter" ? { query: { supported_parameters: "tools" } } : undefined;
  for await (const m of client.models.list(opts)) {
    const extra = m as typeof m & { name?: unknown; display_name?: unknown };
    const name = typeof extra.display_name === "string" ? extra.display_name : typeof extra.name === "string" ? extra.name : undefined;
    raw.push({ id: m.id, name, created: m.created });
  }
  return normalizeModels(s.provider, raw);
}

/** The models the provider offers now, newest first per family; the built-in list when it can't be asked. */
export async function listModels(s: AiSettings, deps: AdminDeps = {}): Promise<AiModelList> {
  try {
    return modelList(s.provider, await fetchModels(s, deps), "provider", undefined, Date.now(), s.model);
  } catch (e) {
    return modelList(s.provider, builtinModels(s.provider), "builtin", plainAiError(e), undefined, s.model);
  }
}

/** Subscription access without a key to ask with: the cached list, else the built-in one (no error to show). */
export function offlineModels(s: AiSettings, cached: { models: AiModelChoice[]; fetchedAt: number } | undefined): AiModelList {
  return cached && cached.models.length ? modelList(s.provider, cached.models, "cache", undefined, cached.fetchedAt, s.model) : modelList(s.provider, builtinModels(s.provider), "builtin", undefined, undefined, s.model);
}

/** One short request with these settings: did it answer, and how fast. For a subscription, one CLI turn. */
export async function testConnection(s: AiSettings, deps: AdminDeps = {}, timeoutMs = 45_000): Promise<AiTestResult> {
  const model = s.model ?? (s.provider === "anthropic" ? DEFAULT_ANTHROPIC_MODEL : "");
  const t0 = Date.now();
  try {
    const p = (deps.provider ?? createProvider)({ ...s, maxTokens: Math.max(s.maxTokens ?? 0, 2048) });
    const r = await p.turn({
      system: "This is a connection test from the controller's Settings page. Reply with the single word OK.",
      tools: [],
      history: p.userMessage("Connection test. Reply OK.", undefined),
      signal: AbortSignal.timeout(timeoutMs),
      onText: () => undefined,
    });
    return { ok: true, model, ms: Date.now() - t0, reply: r.text.trim().slice(0, 80) || undefined, error: undefined };
  } catch (e) {
    // the CLIs' errors are already plain words (and aren't about API keys)
    const error = s.access === "subscription" && e instanceof Error ? e.message : plainAiError(e);
    return { ok: false, model, ms: Date.now() - t0, reply: undefined, error };
  }
}
