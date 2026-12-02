import { describe, expect, it } from "vitest";
import type { AiSettings as StoredAi } from "@mc/protocol";
import { listModels, plainAiError, testConnection } from "../src/copilot/admin.js";
import { effectiveAiSettings } from "../src/copilot/factory.js";
import type { AiSettings, Provider } from "../src/copilot/provider.js";
import { keySource, Settings, validateAi } from "../src/settings.js";
import { Store } from "../src/store.js";

const anthropic: AiSettings = { provider: "anthropic", model: "claude-opus-5-5", baseUrl: undefined, apiKey: undefined };
/** as Settings stores it */
const stored: StoredAi = { provider: "anthropic", model: "claude-opus-5-5", baseUrl: undefined, apiKey: undefined };

function pages<T>(items: T[]) {
  return {
    async *[Symbol.asyncIterator]() {
      for (const i of items) yield i;
    },
  };
}
const info = (id: string, line: string | null, created: string, extra: Record<string, unknown> = {}) => ({
  id,
  display_name: id.replace("claude-", "Claude ").replace(/-(\d)-(\d)$/, " $1.$2"),
  line,
  created_at: created,
  lifecycle: "active",
  capabilities: { effort: { supported: true, low: { supported: true }, medium: { supported: true }, high: { supported: true }, xhigh: { supported: false }, max: { supported: true } } },
  ...extra,
});

describe("Settings → Copilot", () => {
  it("says where the key comes from without showing it", () => {
    expect(keySource({ ...stored, apiKey: "sk-ant-secret" }, {})).toEqual({ keySource: "stored", envKey: undefined });
    expect(keySource(stored, { ANTHROPIC_API_KEY: "x" })).toEqual({ keySource: "env", envKey: "ANTHROPIC_API_KEY" });
    expect(keySource(stored, { ANTHROPIC_API_KEY: "" })).toEqual({ keySource: "none", envKey: undefined });
    expect(keySource({ ...stored, provider: "openai" }, { ANTHROPIC_API_KEY: "x" })).toEqual({ keySource: "none", envKey: undefined });
    const store = new Store(":memory:");
    const s = new Settings(store.db);
    s.set("ai", { ...stored, apiKey: "sk-ant-secret" });
    const view = s.publicView({ AI_EFFORT: "high" });
    expect(JSON.stringify(view)).not.toContain("sk-ant-secret");
    expect(view.ai).toMatchObject({ keySource: "stored", hasApiKey: true, effort: undefined, effortDefault: "high", fallbacks: true, maxTokens: undefined });
    store.close();
  });

  it("stores thinking and the advanced fields; switching provider drops the old provider's key", () => {
    const cur: StoredAi = { ...stored, apiKey: "k1" };
    expect(validateAi({ provider: "anthropic", model: "claude-sonnet-5-5", effort: "max", fallbacks: false, maxTokens: 8000 }, cur)).toEqual({ ...cur, model: "claude-sonnet-5-5", effort: "max", fallbacks: false, maxTokens: 8000 });
    expect(validateAi({ provider: "anthropic", model: "m", effort: null, maxTokens: null }, { ...cur, effort: "low", maxTokens: 9000 })).toMatchObject({ effort: undefined, maxTokens: undefined, apiKey: "k1" });
    expect(() => validateAi({ provider: "anthropic", model: "m", effort: "huge" }, cur)).toThrow(/effort must be one of low, medium, high, xhigh, max/);
    expect(() => validateAi({ provider: "anthropic", model: "m", maxTokens: 10 }, cur)).toThrow(/maxTokens must be a whole number from 1024 to 128000/);
    expect(validateAi({ provider: "openai", model: "gpt-x" }, cur).apiKey).toBeUndefined();
    expect(validateAi({ provider: "openai", model: "gpt-x", apiKey: "k2" }, cur).apiKey).toBe("k2");
  });

  it("the copilot runs with what Settings stores, the environment filling the rest", () => {
    const env = { AI_EFFORT: "low", AI_MODEL: "env-model", AI_API_KEY: "env-key" };
    expect(effectiveAiSettings({ ...stored, model: "", effort: "max" }, env)).toMatchObject({ provider: "anthropic", model: "env-model", effort: "max", apiKey: "env-key" });
    expect(effectiveAiSettings({ ...stored, apiKey: "stored" }, env)).toMatchObject({ effort: "low", apiKey: "stored" });
    // the env key of another provider isn't used
    expect(effectiveAiSettings({ provider: "openai", model: "gpt-x", baseUrl: undefined, apiKey: undefined }, { ...env, AI_PROVIDER: "anthropic", OPENAI_API_KEY: "oa" })).toMatchObject({ provider: "openai", apiKey: "oa" });
  });

  it("lists the provider's models newest first, featuring the newest of each family", async () => {
    const models = [
      info("claude-sonnet-5", "sonnet", "2026-03-01T00:00:00Z"),
      info("claude-opus-5-5", "opus", "2026-09-01T00:00:00Z", { display_name: "Claude Opus 5.5" }),
      info("claude-opus-5", "opus", "2026-02-01T00:00:00Z"),
      info("claude-sonnet-5-5", "sonnet", "2026-09-02T00:00:00Z"),
      info("claude-old", "haiku", "2025-01-01T00:00:00Z", { lifecycle: "retired" }),
      info("claude-mystery", null, "2026-10-01T00:00:00Z", { capabilities: null }),
    ];
    let asked: unknown;
    const r = await listModels({ ...anthropic, model: "claude-opus-5" }, { anthropic: () => ({ models: { list: (p: unknown) => ((asked = p), pages(models)) } }) as never });
    expect(asked).toEqual({ limit: 100 });
    expect(r.source).toBe("provider");
    expect(r.models.map((m) => [m.id, m.featured])).toEqual([
      ["claude-mystery", true],
      ["claude-sonnet-5-5", true],
      ["claude-opus-5-5", true],
      ["claude-sonnet-5", false],
      ["claude-opus-5", true], // the one in use stays visible
    ]);
    expect(r.models.find((m) => m.id === "claude-opus-5-5")).toMatchObject({ name: "Claude Opus 5.5", note: "Most capable. Slower, and costs the most per reply.", efforts: ["low", "medium", "high", "max"] });
    expect(r.models[0]).toMatchObject({ line: undefined, note: undefined, efforts: undefined });
  });

  it("when the provider can't be asked, shows the models this version knows and why", async () => {
    const r = await listModels(anthropic, {
      anthropic: () => ({ models: { list: () => { throw Object.assign(new Error("401 invalid x-api-key"), { status: 401 }); } } }) as never,
    });
    expect(r).toMatchObject({ source: "builtin", error: "The provider didn't accept the API key (or there isn't one)." });
    expect(r.models.map((m) => m.id)).toEqual(["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-fable-5-2"]);
    const o = await listModels({ ...anthropic, provider: "openai", model: "x" }, { openai: () => ({ models: { list: () => pages([{ id: "llama3" }, { id: "gpt-x" }]) } }) as never });
    expect(o.models.map((m) => m.id)).toEqual(["gpt-x", "llama3"]);
  });

  it("the connection test makes one short request and reports the answer or a plain error", async () => {
    const ok: Provider = {
      id: "t",
      userMessage: (t) => [t],
      toolResults: () => [],
      turn: async (req) => {
        expect(req.tools).toEqual([]);
        return { assistant: [], text: " OK ", toolCalls: [], stop: "end_turn", stopDetail: undefined };
      },
    };
    let built: AiSettings | undefined;
    const r = await testConnection(anthropic, { provider: (s) => ((built = s), ok) });
    expect(r).toMatchObject({ ok: true, model: "claude-opus-5-5", reply: "OK", error: undefined });
    expect(built?.maxTokens).toBe(2048);
    const bad: Provider = { ...ok, turn: async () => { throw Object.assign(new Error("Connection error."), {}); } };
    expect(await testConnection(anthropic, { provider: () => bad })).toMatchObject({ ok: false, error: "Couldn't reach the provider. Check the network or the server address." });
    expect(plainAiError(new Error("weird sk-abcdefghijklmnop failure"))).toBe("weird sk-… failure");
  });
});
