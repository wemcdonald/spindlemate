import { describe, expect, it } from "vitest";
import type { AiModelChoice } from "@spindlemate/protocol";
import { createProvider } from "../src/copilot/factory.js";
import { builtinModels, classifyModel, ModelCache, normalizeModels, resolveTier, tierChoices, type TierChange } from "../src/copilot/models.js";
import { maxTokensParam, OpenAICompatibleProvider, reasoningParams } from "../src/copilot/openai.js";
import { OpenAIResponsesProvider } from "../src/copilot/openaiResponses.js";
import type { AiSettings } from "../src/copilot/provider.js";
import { migrateAi, Settings } from "../src/settings.js";
import { Store } from "../src/store.js";

const m = (id: string, tier: string | undefined, created?: number): AiModelChoice => ({ id, name: id, line: undefined, note: undefined, featured: false, efforts: undefined, tier, created });

function stream<T>(items: T[]) {
  return {
    async *[Symbol.asyncIterator]() {
      for (const i of items) yield i;
    },
  };
}

describe("AI settings: migration and per-provider settings", () => {
  it("migrates the old flat shape to the old provider's entry", () => {
    expect(migrateAi({ provider: "anthropic", model: "claude-sonnet-5-5", apiKey: "k", effort: "high", fallbacks: false, maxTokens: 9000 })).toEqual({
      provider: "anthropic",
      providers: { anthropic: { model: "claude-sonnet-5-5", apiKey: "k", effort: "high", fallbacks: false, maxTokens: 9000 } },
    });
    expect(migrateAi({ provider: "openai", model: "gpt-5.5", apiKey: "sk" })).toEqual({ provider: "openai", providers: { openai: { model: "gpt-5.5", apiKey: "sk" } } });
    expect(migrateAi({ provider: "openai", model: "gpt-5.5", baseUrl: "https://api.openai.com/v1" })).toEqual({ provider: "openai", providers: { openai: { model: "gpt-5.5" } } });
    expect(migrateAi({ provider: "openai", model: "llama3", baseUrl: "http://localhost:11434/v1" })).toEqual({ provider: "custom", providers: { custom: { model: "llama3", baseUrl: "http://localhost:11434/v1" } } });
    expect(migrateAi({ provider: "openai", model: "x/y", baseUrl: "https://openrouter.ai/api/v1/", apiKey: "or" })).toEqual({ provider: "openrouter", providers: { openrouter: { model: "x/y", apiKey: "or" } } });
    // the new shape passes through; unknown providers are dropped
    const now = { provider: "google", providers: { google: { model: "tier:pro" }, bogus: { model: "x" } } };
    expect(migrateAi(now)).toEqual({ provider: "google", providers: { google: { model: "tier:pro" } } });
    expect(migrateAi(undefined)).toEqual({ provider: "anthropic", providers: {} });
  });

  it("reads the old shape out of the database", () => {
    const store = new Store(":memory:");
    store.db.exec("CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    store.db.prepare("INSERT INTO settings (key, value) VALUES ('ai', ?)").run(JSON.stringify({ provider: "openai", model: "qwen", baseUrl: "http://10.0.0.5:8000/v1" }));
    const s = new Settings(store.db);
    expect(s.get("ai")).toEqual({ provider: "custom", providers: { custom: { model: "qwen", baseUrl: "http://10.0.0.5:8000/v1" } } });
    expect(s.publicView({}).ai).toMatchObject({ provider: "custom", model: "qwen", resolvedModel: "qwen", baseUrl: "http://10.0.0.5:8000/v1", keySource: "none" });
    store.close();
  });

  it("a PUT changes only that provider's entry; switching back is one click", () => {
    const store = new Store(":memory:");
    const s = new Settings(store.db);
    s.put("ai", { provider: "anthropic", model: "claude-sonnet-5-5", apiKey: "sk-ant", effort: "high" });
    s.put("ai", { provider: "google", model: "tier:flash", apiKey: "g-key" });
    expect(s.get("ai").provider).toBe("google");
    s.put("ai", { provider: "anthropic" }); // back: model, key and thinking as they were
    expect(s.get("ai")).toEqual({
      provider: "anthropic",
      providers: { anthropic: { model: "claude-sonnet-5-5", apiKey: "sk-ant", effort: "high" }, google: { model: "tier:flash", apiKey: "g-key" } },
    });
    // a key for another provider without switching to it; "" clears; omitted keeps
    s.put("ai", { provider: "xai", apiKey: "xai-key", activate: false });
    expect(s.get("ai").provider).toBe("anthropic");
    expect(s.get("ai").providers.xai).toEqual({ model: "tier:grok", apiKey: "xai-key" });
    s.put("ai", { provider: "google", apiKey: "", activate: false });
    expect(s.get("ai").providers.google).toEqual({ model: "tier:flash" });
    // base URL: omitted keeps, "" goes back to the provider's own
    s.put("ai", { provider: "openrouter", model: "anthropic/claude-opus-5.5", baseUrl: "https://proxy.example/v1", activate: false });
    s.put("ai", { provider: "openrouter", model: "x/y", activate: false });
    expect(s.get("ai").providers.openrouter?.baseUrl).toBe("https://proxy.example/v1");
    s.put("ai", { provider: "openrouter", baseUrl: "", activate: false });
    expect(s.get("ai").providers.openrouter?.baseUrl).toBeUndefined();
    expect(() => s.put("ai", { provider: "custom", model: "llama3" })).toThrow(/custom provider needs its server address/);
    expect(() => s.put("ai", { provider: "openrouter", model: "tier:opus" })).toThrow(/no tiers/);
    expect(() => s.put("ai", { provider: "anthropic", model: "tier:Opus!" })).toThrow(/tier:<name>/);
    expect(() => s.put("ai", { provider: "nope" })).toThrow(/provider must be one of anthropic, openai, google, xai, openrouter, custom/);

    const view = s.publicView({ OPENAI_API_KEY: "sk-env" });
    expect(JSON.stringify(view)).not.toMatch(/sk-ant|xai-key|sk-env/);
    expect(view.ai).toMatchObject({ provider: "anthropic", model: "claude-sonnet-5-5", resolvedModel: "claude-sonnet-5-5", hasApiKey: true, keySource: "stored", effort: "high" });
    expect(view.ai.providers.google).toMatchObject({ configured: true, hasKey: false, keySource: "none", model: "tier:flash", resolvedModel: "gemini-2.5-flash" });
    expect(view.ai.providers.openai).toMatchObject({ configured: true, hasKey: false, keySource: "env", envKey: "OPENAI_API_KEY", model: "tier:sol", resolvedModel: "gpt-6.2-sol" });
    expect(view.ai.providers.custom).toMatchObject({ configured: false, model: "", resolvedModel: undefined });
    store.close();
  });
});

describe("model tiers", () => {
  it("classifies models by provider and leaves out what isn't a chat model", () => {
    const tier = (p: Parameters<typeof classifyModel>[0], id: string, line?: string) => {
      const c = classifyModel(p, id, line);
      return c === "exclude" ? "exclude" : c.tier;
    };
    expect(tier("anthropic", "claude-whatever", "mythos")).toBe("mythos");
    expect(tier("anthropic", "claude-opus-5-5")).toBe("opus");
    expect(["gpt-5.5", "gpt-4o", "gpt-5.5-2026-04-23", "gpt-5.4-mini", "gpt-5.4-nano", "gpt-6.2-sol", "gpt-5.2-pro", "gpt-5.1-codex", "o3"].map((id) => tier("openai", id))).toEqual([
      "gpt",
      "gpt",
      "gpt",
      "mini",
      "nano",
      "sol",
      undefined,
      undefined,
      undefined,
    ]);
    for (const id of ["text-embedding-3-large", "tts-1", "whisper-1", "dall-e-3", "gpt-image-1", "gpt-4o-audio-preview", "gpt-realtime", "gpt-4o-mini-transcribe", "gpt-4o-search-preview", "omni-moderation-latest"]) {
      expect(tier("openai", id), id).toBe("exclude");
    }
    expect(["gemini-2.5-pro", "gemini-2.5-flash", "gemini-2.5-flash-lite", "gemini-3-pro-preview", "gemini-2.5-flash-lite-preview-06-17", "gemma-3-27b-it"].map((id) => tier("google", id))).toEqual([
      "pro",
      "flash",
      "flash-lite",
      "pro",
      "flash-lite",
      undefined,
    ]);
    expect(["gemini-embedding-001", "gemini-2.5-flash-image", "gemini-2.5-flash-preview-tts", "gemini-2.0-flash-live-001", "imagen-4.0-generate-001"].map((id) => tier("google", id))).toEqual(Array(5).fill("exclude"));
    expect(["grok-4", "grok-4-0709", "grok-4-fast-reasoning", "grok-4-1-fast-non-reasoning", "grok-3-mini", "grok-code-fast-1", "grok-2-image-1212"].map((id) => tier("xai", id))).toEqual([
      "grok",
      "grok",
      "fast",
      "fast",
      "fast",
      undefined,
      "exclude",
    ]);
    expect(tier("openrouter", "openai/gpt-5.5")).toBeUndefined();
  });

  it("the newest in a tier: the latest release, else the highest version in the id", () => {
    expect(resolveTier([m("claude-opus-5", "opus", 100), m("claude-opus-5-5", "opus", 300), m("claude-sonnet-6", "sonnet", 900)], "opus")?.id).toBe("claude-opus-5-5");
    // no release times: by version; a stable release before its preview; the alias before a snapshot
    expect(resolveTier([m("gemini-2.5-pro", "pro"), m("gemini-3-pro-preview", "pro"), m("gemini-2.0-pro", "pro")], "pro")?.id).toBe("gemini-3-pro-preview");
    expect(resolveTier([m("gemini-3-pro-preview", "pro"), m("gemini-3-pro", "pro")], "pro")?.id).toBe("gemini-3-pro");
    expect(resolveTier([m("gpt-5.4-mini-2026-03-17", "mini"), m("gpt-5.4-mini", "mini"), m("gpt-5-mini", "mini")], "mini")?.id).toBe("gpt-5.4-mini");
    expect(resolveTier([m("grok-4", "grok"), m("grok-4.1", "grok"), m("grok-3", "grok")], "grok")?.id).toBe("grok-4.1");
    expect(resolveTier([m("a", "x")], "opus")).toBeUndefined();
    expect(resolveTier([], "opus")).toBeUndefined();
  });

  it("normalizes a provider's list: tiers, release times, newest first, the newest of each tier featured", () => {
    const list = normalizeModels("openai", [
      { id: "gpt-5.4-mini", created: 1_770_000_000 },
      { id: "text-embedding-3-small", created: 1_700_000_000 },
      { id: "gpt-5.5", created: 1_776_000_000 },
      { id: "gpt-5-mini", created: 1_754_000_000 },
      { id: "gpt-5.2-pro", created: 1_765_000_000 },
    ]);
    expect(list.map((x) => [x.id, x.tier, x.featured])).toEqual([
      ["gpt-5.5", "gpt", true],
      ["gpt-5.4-mini", "mini", true],
      ["gpt-5.2-pro", undefined, true],
      ["gpt-5-mini", "mini", false],
    ]);
    expect(tierChoices("openai", list).map((t) => `${t.label} → ${t.model}`)).toEqual(["GPT → gpt-5.5", "Mini → gpt-5.4-mini"]);
    expect(normalizeModels("google", [{ id: "models/gemini-2.5-flash-lite" }])[0]).toMatchObject({ id: "gemini-2.5-flash-lite", tier: "flash-lite" });
    expect(tierChoices("xai", builtinModels("xai")).map((t) => t.label)).toEqual(["Grok", "Grok fast"]);
  });
});

describe("model cache", () => {
  const settingsFor = (provider: AiSettings["provider"]): AiSettings => ({ provider, model: undefined, baseUrl: undefined, apiKey: "k" });

  function cache(fetch: (s: AiSettings) => Promise<AiModelChoice[]>) {
    const store = new Store(":memory:");
    let t = 1_000_000;
    const c = new ModelCache({ store, fetch, plainError: (e) => `plain: ${e instanceof Error ? e.message : String(e)}`, now: () => t });
    return { c, store, tick: (ms: number) => (t += ms) };
  }

  it("fetches once, serves the cache for an hour, then asks again", async () => {
    let calls = 0;
    const { c, store, tick } = cache(async () => (calls++, [m("claude-opus-5-5", "opus", 10)]));
    expect(await c.list(settingsFor("anthropic"))).toMatchObject({ source: "provider", fetchedAt: 1_000_000, tiers: [{ ref: "tier:opus", model: "claude-opus-5-5" }] });
    tick(30 * 60_000);
    expect(await c.list(settingsFor("anthropic"))).toMatchObject({ source: "cache", fetchedAt: 1_000_000 });
    expect(calls).toBe(1);
    tick(31 * 60_000);
    expect((await c.list(settingsFor("anthropic"))).source).toBe("provider");
    expect(calls).toBe(2);
    expect((await c.list(settingsFor("anthropic"), { force: true })).source).toBe("provider");
    expect(calls).toBe(3);
    // one request at a time per provider
    await Promise.all([c.refresh(settingsFor("anthropic")), c.refresh(settingsFor("anthropic"))]);
    expect(calls).toBe(4);
    store.close();
  });

  it("offline: the cached list with the error, else the built-in list", async () => {
    let fail = false;
    const { c, store, tick } = cache(async () => {
      if (fail) throw new Error("ENOTFOUND");
      return [m("gemini-9-pro", "pro")];
    });
    fail = true;
    const first = await c.list(settingsFor("google"));
    expect(first).toMatchObject({ source: "builtin", error: "plain: ENOTFOUND" });
    expect(first.models.map((x) => x.id)).toEqual(["gemini-2.5-pro", "gemini-2.5-flash", "gemini-2.5-flash-lite"]);
    expect(c.resolve("google", "tier:pro")).toBe("gemini-2.5-pro");
    fail = false;
    await c.list(settingsFor("google"));
    expect(c.resolve("google", "tier:pro")).toBe("gemini-9-pro");
    fail = true;
    tick(2 * 3_600_000);
    expect(await c.list(settingsFor("google"))).toMatchObject({ source: "cache", error: "plain: ENOTFOUND", models: [{ id: "gemini-9-pro" }] });
    expect(c.resolve("google", "tier:pro")).toBe("gemini-9-pro");
    expect(c.resolve("google", "gemini-pinned")).toBe("gemini-pinned");
    store.close();
  });

  it("a draft address is asked without being stored", async () => {
    const { c, store } = cache(async (s) => [m(`at-${s.baseUrl}`, undefined)]);
    expect(await c.list({ ...settingsFor("custom"), baseUrl: "http://a/v1" }, { cache: false })).toMatchObject({ source: "provider", models: [{ id: "at-http://a/v1" }], tiers: [] });
    expect(c.cached("custom")).toBeUndefined();
    store.close();
  });

  it("refreshes the set-up providers on start; a followed tier that moves to a newer model is noted once", async () => {
    let models = [m("claude-opus-5-5", "opus", 10)];
    const asked: string[] = [];
    const { c, store } = cache(async (s) => (asked.push(s.provider), models));
    const changes: TierChange[] = [];
    c.onTierChange = (x) => changes.push(x);
    c.start(() => [settingsFor("anthropic")], () => [{ provider: "anthropic", tier: "opus" }]);
    await c.refresh(settingsFor("anthropic")); // joins the start-up refresh
    c.stop();
    expect(asked).toEqual(["anthropic"]);
    expect(changes).toEqual([]); // first seen: only recorded
    models = [{ ...m("claude-opus-5-6", "opus", 20), name: "Claude Opus 5.6" }, ...models];
    await c.refresh(settingsFor("anthropic"));
    expect(changes).toEqual([{ provider: "anthropic", tier: "opus", from: "claude-opus-5-5", to: "claude-opus-5-6", name: "Claude Opus 5.6", label: "Opus" }]);
    await c.refresh(settingsFor("anthropic"));
    expect(changes).toHaveLength(1);
    store.close();
  });
});

describe("OpenAI (Responses API)", () => {
  const tools = [{ name: "read_status", description: "Read the machine status", inputSchema: { type: "object", properties: {} } }] as never;

  it("streams a turn, calls tools, and carries reasoning items back on the next request", async () => {
    const bodies: Record<string, unknown>[] = [];
    const reasoning = { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "ENC" };
    const call = { type: "function_call", id: "fc_1", call_id: "call_1", name: "read_status", arguments: '{"verbose":true}', status: "completed" };
    const msg = { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Idle and homed.", annotations: [] }] };
    const replies: unknown[][] = [
      [{ type: "response.completed", response: { status: "completed", output: [reasoning, call] } }],
      [
        { type: "response.output_text.delta", delta: "Idle " },
        { type: "response.output_text.delta", delta: "and homed." },
        { type: "response.completed", response: { status: "completed", output: [msg] } },
      ],
    ];
    const client = {
      responses: {
        create: async (body: Record<string, unknown>) => {
          bodies.push(structuredClone(body));
          return stream(replies.shift()!);
        },
      },
    };
    const p = new OpenAIResponsesProvider({ model: "gpt-6.2-sol", effort: "high", maxTokens: 4000, client: client as never });
    const history: unknown[] = [...p.userMessage("Status?", "ctx")];
    const r1 = await p.turn({ system: "sys", tools, history, signal: undefined, onText: () => undefined });
    expect(r1).toMatchObject({ stop: "tool_use", toolCalls: [{ id: "call_1", name: "read_status", input: { verbose: true } }] });
    expect(bodies[0]).toMatchObject({
      model: "gpt-6.2-sol",
      instructions: "sys",
      store: false,
      stream: true,
      include: ["reasoning.encrypted_content"],
      reasoning: { effort: "high" },
      max_output_tokens: 4000,
      tools: [{ type: "function", name: "read_status", strict: false }],
      input: [{ type: "message", role: "user", content: "ctx\n\nStatus?" }],
    });
    history.push(...r1.assistant, ...p.toolResults([{ id: "call_1", content: "Idle", isError: false }]));
    const streamed: string[] = [];
    const r2 = await p.turn({ system: "sys", tools, history, signal: undefined, onText: (d) => streamed.push(d) });
    expect(r2).toMatchObject({ stop: "end_turn", text: "Idle and homed.", toolCalls: [] });
    expect(streamed).toEqual(["Idle ", "and homed."]);
    // the reasoning item (with its encrypted content) and the call go back unchanged, then the result
    expect((bodies[1] as { input: unknown[] }).input).toEqual([{ type: "message", role: "user", content: "ctx\n\nStatus?" }, reasoning, call, { type: "function_call_output", call_id: "call_1", output: "Idle" }]);
  });

  it("maps refusals, the token limit and failures; older chat models get no reasoning settings", async () => {
    const one = (events: unknown[]) => ({ responses: { create: async () => stream(events) } }) as never;
    const turn = (p: OpenAIResponsesProvider) => p.turn({ system: "s", tools: [], history: [], signal: undefined, onText: () => undefined });
    const refused = new OpenAIResponsesProvider({ model: "gpt-5.5", client: one([{ type: "response.completed", response: { status: "completed", output: [{ type: "message", id: "m", role: "assistant", status: "completed", content: [{ type: "refusal", refusal: "Not that." }] }] } }]) });
    expect(await turn(refused)).toMatchObject({ stop: "refusal", stopDetail: "Not that." });
    const cut = new OpenAIResponsesProvider({ model: "gpt-5.5", client: one([{ type: "response.incomplete", response: { status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output: [] } }]) });
    expect(await turn(cut)).toMatchObject({ stop: "max_tokens" });
    const failed = new OpenAIResponsesProvider({ model: "gpt-5.5", client: one([{ type: "response.failed", response: { status: "failed", error: { message: "boom" }, output: [] } }]) });
    await expect(turn(failed)).rejects.toThrow(/boom/);
    const err = new OpenAIResponsesProvider({ model: "gpt-5.5", client: one([{ type: "error", code: "server_error", message: "oops" }]) });
    await expect(turn(err)).rejects.toThrow(/oops/);
    const old = new OpenAIResponsesProvider({ model: "gpt-4.1", client: one([]) }).buildParams({ system: "s", tools: [], history: [] });
    expect(old).not.toHaveProperty("reasoning");
    expect(old).not.toHaveProperty("include");
  });

  it("the factory builds each provider on its own address", () => {
    const base: AiSettings = { provider: "openai", model: "gpt-5.5", baseUrl: undefined, apiKey: "k" };
    expect(createProvider(base).id).toBe("openai-responses:gpt-5.5");
    expect(createProvider({ ...base, provider: "google", model: "gemini-2.5-pro" }).id).toBe("google:https://generativelanguage.googleapis.com/v1beta/openai/:gemini-2.5-pro");
    expect(createProvider({ ...base, provider: "xai", model: "grok-4" }).id).toBe("xai:https://api.x.ai/v1:grok-4");
    expect(createProvider({ ...base, provider: "openrouter", model: "a/b" }).id).toBe("openrouter:https://openrouter.ai/api/v1:a/b");
    expect(createProvider({ ...base, provider: "custom", model: "llama3", baseUrl: "http://localhost:11434/v1" }).id).toBe("custom:http://localhost:11434/v1:llama3");
    expect(() => createProvider({ ...base, provider: "custom", model: "llama3" })).toThrow(/server address/);
    expect(() => createProvider({ ...base, model: undefined })).toThrow(/Pick a model/);
  });
});

describe("OpenAI-compatible providers", () => {
  it("send each provider's reasoning and reply-length parameters", () => {
    expect(reasoningParams("google", "gemini-2.5-pro", "max")).toEqual({ reasoning_effort: "high" });
    expect(reasoningParams("google", "gemini-2.5-pro", undefined)).toEqual({ reasoning_effort: "medium" });
    expect(reasoningParams("xai", "grok-3-mini", "medium")).toEqual({ reasoning_effort: "low" });
    expect(reasoningParams("xai", "grok-3-mini", "xhigh")).toEqual({ reasoning_effort: "high" });
    expect(reasoningParams("xai", "grok-4", "high")).toEqual({}); // grok-4 rejects it
    expect(reasoningParams("openrouter", "x/y", "max")).toEqual({ reasoning: { effort: "xhigh" } });
    expect(reasoningParams("openrouter", "x/y", "low")).toEqual({ reasoning: { effort: "low" } });
    expect(reasoningParams("custom", "llama3", "high")).toEqual({});
    expect(maxTokensParam("xai", 5000)).toEqual({ max_completion_tokens: 5000 });
    expect(maxTokensParam("google", 5000)).toEqual({ max_tokens: 5000 });
    expect(maxTokensParam("openrouter", undefined)).toEqual({});
    const p = new OpenAICompatibleProvider({ flavor: "xai", model: "grok-3-mini", maxTokens: 3000, effort: "high", client: {} as never });
    expect(p.buildParams({ system: "s", tools: [], history: [] })).toMatchObject({ model: "grok-3-mini", max_completion_tokens: 3000, reasoning_effort: "high", stream: true });
  });

  it("OpenRouter: the reasoning goes back unchanged with the tool call; Gemini: the thought signature", async () => {
    const bodies: { messages: unknown[] }[] = [];
    const chunks = [
      { choices: [{ index: 0, delta: { reasoning: "Need the ", reasoning_details: [{ type: "reasoning.text", index: 0, text: "Need the " }] }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { reasoning: "status.", reasoning_details: [{ type: "reasoning.text", index: 0, text: "status.", signature: "sig" }] }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "read_status", arguments: "{}" }, extra_content: { google: { thought_signature: "TS" } } }] }, finish_reason: "tool_calls" }] },
    ];
    const client = { chat: { completions: { create: async (b: { messages: unknown[] }) => (bodies.push(b), stream(chunks)) } } };
    const p = new OpenAICompatibleProvider({ flavor: "openrouter", model: "x/y", effort: "high", client: client as never });
    const r = await p.turn({ system: "s", tools: [], history: p.userMessage("hi", undefined), signal: undefined, onText: () => undefined });
    expect(r.stop).toBe("tool_use");
    expect(r.assistant).toEqual([
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "c1", type: "function", function: { name: "read_status", arguments: "{}" }, extra_content: { google: { thought_signature: "TS" } } }],
        reasoning: "Need the status.",
        reasoning_details: [{ type: "reasoning.text", index: 0, text: "Need the status.", signature: "sig" }],
      },
    ]);
    expect(bodies[0]).toMatchObject({ reasoning: { effort: "high" } });
  });
});
