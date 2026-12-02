import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import { AI_EFFORTS, type AiEffort, type AiModelChoice, type AiModelList, type AiTestResult } from "@mc/protocol";
import { DEFAULT_ANTHROPIC_MODEL } from "./anthropic.js";
import { createProvider } from "./factory.js";
import type { AiSettings, Provider } from "./provider.js";

/**
 * Settings → Copilot: the models a provider offers, and a one-request connection test. Keys stay
 * on the server; errors come back in plain words.
 */

/** One line on when to pick a model, for the Claude families. */
const LINE_NOTES: Record<string, string> = {
  opus: "Most capable. Slower, and costs the most per reply.",
  sonnet: "Faster and cheaper than Opus.",
  haiku: "Fastest and cheapest.",
};

/** Shown when the provider can't be asked (no key yet, offline). */
const KNOWN_ANTHROPIC: { id: string; name: string; line: string }[] = [
  { id: "claude-opus-5-5", name: "Claude Opus 5.5", line: "opus" },
  { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", line: "sonnet" },
  { id: "claude-haiku-5-5", name: "Claude Haiku 5.5", line: "haiku" },
  { id: "claude-fable-5-2", name: "Claude Fable 5.2", line: "fable" },
];

export interface AdminDeps {
  /** tests: stand-ins for the SDK clients */
  anthropic?: (s: AiSettings) => Pick<Anthropic, "models">;
  openai?: (s: AiSettings) => Pick<OpenAI, "models">;
  provider?: (s: AiSettings) => Provider;
}

const anthropicClient = (s: AiSettings) => new Anthropic({ ...(s.apiKey !== undefined ? { apiKey: s.apiKey } : {}), ...(s.baseUrl !== undefined ? { baseURL: s.baseUrl } : {}) });
const openaiClient = (s: AiSettings) => new OpenAI({ apiKey: s.apiKey ?? "none", ...(s.baseUrl !== undefined ? { baseURL: s.baseUrl } : {}) });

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

function featured(list: AiModelChoice[], current: string | undefined): AiModelChoice[] {
  const seen = new Set<string>();
  return list.map((m) => {
    const key = m.line ?? m.id;
    const first = !seen.has(key);
    seen.add(key);
    return { ...m, featured: first || m.id === current };
  });
}

/** The models the provider offers, newest first per family; the known Claude models when it can't be asked. */
export async function listModels(s: AiSettings, deps: AdminDeps = {}): Promise<AiModelList> {
  try {
    if (s.provider === "openai") {
      const client = (deps.openai ?? openaiClient)(s);
      const out: AiModelChoice[] = [];
      for await (const m of client.models.list()) out.push({ id: m.id, name: m.id, line: undefined, note: undefined, featured: true, efforts: undefined });
      out.sort((a, b) => a.id.localeCompare(b.id));
      return { provider: "openai", models: out, source: "provider", error: undefined };
    }
    const client = (deps.anthropic ?? anthropicClient)(s);
    const raw: Anthropic.Models.ModelInfo[] = [];
    for await (const m of client.models.list({ limit: 100 })) if (m.lifecycle !== "retired") raw.push(m);
    raw.sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
    const models = raw.map((m) => ({ id: m.id, name: m.display_name || m.id, line: m.line ?? undefined, note: m.line ? LINE_NOTES[m.line] : undefined, featured: false, efforts: efforts(m.capabilities) }));
    return { provider: "anthropic", models: featured(models, s.model), source: "provider", error: undefined };
  } catch (e) {
    const known = s.provider === "anthropic" ? KNOWN_ANTHROPIC.map((m) => ({ ...m, note: LINE_NOTES[m.line], featured: true, efforts: undefined })) : [];
    return { provider: s.provider, models: known, source: "builtin", error: plainAiError(e) };
  }
}

/** One short request with these settings: did it answer, and how fast. */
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
    return { ok: false, model, ms: Date.now() - t0, reply: undefined, error: plainAiError(e) };
  }
}
