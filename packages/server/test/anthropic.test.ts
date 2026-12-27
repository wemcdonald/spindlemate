import Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it } from "vitest";
import { AnthropicProvider } from "../src/copilot/anthropic.js";
import { ProviderError } from "../src/copilot/provider.js";
import { readTools, specOf } from "../src/copilot/tools.js";

type Params = Record<string, unknown> & { messages: unknown[] };

/** Fake client: records the stream params and replays canned messages. No network. */
function fakeClient(replies: (Partial<Anthropic.Beta.Messages.BetaMessage> | Error)[]) {
  const calls: { params: Params; opts: unknown }[] = [];
  const client = {
    beta: {
      messages: {
        stream(params: Params, opts: unknown) {
          calls.push({ params: structuredClone(params), opts });
          const next = replies.shift();
          const handlers: ((d: string) => void)[] = [];
          return {
            on(event: string, fn: (d: string) => void) {
              if (event === "text") handlers.push(fn);
              return this;
            },
            async finalMessage() {
              if (!next) throw new Error("no reply scripted");
              if (next instanceof Error) throw next;
              for (const b of next.content ?? []) if (b.type === "text") handlers.forEach((h) => h(b.text));
              return { id: "msg_1", type: "message", role: "assistant", model: "claude-opus-5-5", stop_details: null, ...next };
            },
          };
        },
      },
    },
  };
  return { client: client as unknown as Anthropic, calls };
}

const tools = readTools.slice(0, 2).map(specOf);

describe("AnthropicProvider", () => {
  it("builds the request: model, effort, adaptive thinking, eager tools, cache breakpoints, fallbacks", async () => {
    const { client, calls } = fakeClient([{ content: [{ type: "text", text: "hi", citations: null }], stop_reason: "end_turn" } as never]);
    const p = new AnthropicProvider({ client });
    const history = p.userMessage("What is the status?", "<machine_context>\nstate: Idle\n</machine_context>");
    const deltas: string[] = [];
    const res = await p.turn({ system: "SYSTEM PROMPT", tools, history, signal: undefined, onText: (d) => deltas.push(d) });
    expect(res).toMatchObject({ text: "hi", stop: "end_turn", toolCalls: [] });
    expect(deltas).toEqual(["hi"]);

    const params = calls[0]!.params;
    expect(params["model"]).toBe("claude-opus-5-5");
    expect(params["output_config"]).toEqual({ effort: "medium" });
    // A changed prompt or history costs the old thinking, not the conversation (the default is a 400).
    expect(params["thinking"]).toEqual({ type: "adaptive", block_binding: { prefix_mismatch_behavior: "drop_block" } });
    expect(params["tool_choice"]).toEqual({ type: "auto" });
    expect(params["betas"]).toEqual(["server-side-fallback-2026-07-01", "compact-2026-01-12", "thinking-binding-controls-2026-08-01"]);
    expect(params["fallbacks"]).toBe("default");
    // Long sessions are summarized server-side, so the history we send stays append-only.
    expect(params["context_management"]).toEqual({ edits: [{ type: "compact_20260112", trigger: { type: "input_tokens", value: 150_000 }, instructions: expect.stringMatching(/work origin/) }] });
    expect(params["cache_control"]).toEqual({ type: "ephemeral" });
    // Frozen system prompt carries the breakpoint; nothing volatile in it.
    expect(params["system"]).toEqual([{ type: "text", text: "SYSTEM PROMPT", cache_control: { type: "ephemeral" } }]);
    const ts = params["tools"] as { name: string; eager_input_streaming: boolean; input_schema: { type: string } }[];
    expect(ts.map((t) => t.name)).toEqual(["get_status", "get_diagnose"]);
    expect(ts.every((t) => t.eager_input_streaming === true && t.input_schema.type === "object")).toBe(true);
    // Volatile machine context goes in the user turn, before Will's text.
    expect(params.messages).toEqual([
      { role: "user", content: [{ type: "text", text: "<machine_context>\nstate: Idle\n</machine_context>" }, { type: "text", text: "What is the status?" }] },
    ]);
  });

  it("honours model, effort and fallbacks=false", () => {
    const { client } = fakeClient([]);
    const params = new AnthropicProvider({ client, model: "claude-sonnet-5-5", effort: "high", fallbacks: false }).buildParams({ system: "s", tools: [], history: [] }) as unknown as Params;
    expect(params["model"]).toBe("claude-sonnet-5-5");
    expect(params["output_config"]).toEqual({ effort: "high" });
    expect(params["betas"]).toEqual(["thinking-binding-controls-2026-08-01"]);
    expect(params["fallbacks"]).toBeUndefined();
    // Sonnet 5.5 isn't in the compaction beta: no context_management, or the API would 400.
    expect(params["context_management"]).toBeUndefined();
    const off = new AnthropicProvider({ client, compactAt: 0 }).buildParams({ system: "s", tools: [], history: [] }) as unknown as Params;
    expect(off["context_management"]).toBeUndefined();
    expect(off["betas"]).toEqual(["server-side-fallback-2026-07-01", "thinking-binding-controls-2026-08-01"]);
  });

  it("returns assistant content unchanged (thinking blocks round-trip) and extracts tool calls", async () => {
    const content = [
      { type: "thinking", thinking: "", signature: "sig-abc" },
      { type: "text", text: "Checking.", citations: null },
      { type: "tool_use", id: "toolu_1", name: "get_status", input: {} },
    ];
    const { client } = fakeClient([{ content, stop_reason: "tool_use" } as never]);
    const p = new AnthropicProvider({ client });
    const res = await p.turn({ system: "s", tools, history: p.userMessage("hi", undefined), signal: undefined, onText: () => {} });
    expect(res.stop).toBe("tool_use");
    expect(res.toolCalls).toEqual([{ id: "toolu_1", name: "get_status", input: {} }]);
    expect(res.assistant).toEqual([{ role: "assistant", content }]);
    expect((res.assistant[0] as { content: unknown }).content).toBe(content);
    expect(p.toolResults([{ id: "toolu_1", content: "{}", isError: false }, { id: "toolu_2", content: "bad", isError: true }])).toEqual([
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "toolu_1", content: "{}" },
          { type: "tool_result", tool_use_id: "toolu_2", content: "bad", is_error: true },
        ],
      },
    ]);
  });

  it("keeps a compaction block in the assistant content and reports it", async () => {
    const content = [
      { type: "compaction", content: "Summary: G55 at bar centre…", encrypted_content: "enc", signature: "sig" },
      { type: "text", text: "Carrying on.", citations: null },
    ];
    const { client } = fakeClient([{ content, stop_reason: "end_turn" } as never]);
    const p = new AnthropicProvider({ client });
    const res = await p.turn({ system: "s", tools, history: p.userMessage("hi", undefined), signal: undefined, onText: () => {} });
    expect(res.compacted).toBe(true);
    expect((res.assistant[0] as { content: unknown }).content).toBe(content);
  });

  it("counts thinking the API left out because the prompt or history changed", async () => {
    const input_transformations = [
      { type: "thinking_dropped", path: "messages.1.content.0", reason: "prefix_binding_mismatch" },
      { type: "thinking_dropped", path: "messages.3.content.0", reason: "model_binding_mismatch" },
    ];
    const { client } = fakeClient([{ content: [{ type: "text", text: "ok", citations: null }], stop_reason: "end_turn", input_transformations } as never]);
    const p = new AnthropicProvider({ client });
    const res = await p.turn({ system: "s", tools, history: p.userMessage("hi", undefined), signal: undefined, onText: () => {} });
    expect(res.droppedThinking).toBe(1);
  });

  it("maps refusal and max_tokens stops", async () => {
    const { client } = fakeClient([
      { content: [], stop_reason: "refusal", stop_details: { type: "refusal", category: "cyber", explanation: "Declined: cyber" } } as never,
      { content: [], stop_reason: "max_tokens" } as never,
    ]);
    const p = new AnthropicProvider({ client });
    const req = { system: "s", tools, history: p.userMessage("x", undefined), signal: undefined, onText: () => {} };
    expect(await p.turn(req)).toMatchObject({ stop: "refusal", stopDetail: "Declined: cyber" });
    expect(await p.turn(req)).toMatchObject({ stop: "max_tokens" });
  });

  it("re-issues the turn on a non-API stream error, rethrows typed API errors", async () => {
    const { client, calls } = fakeClient([new Error("bad partial json"), { content: [{ type: "text", text: "ok", citations: null }], stop_reason: "end_turn" } as never]);
    const p = new AnthropicProvider({ client });
    const req = { system: "s", tools, history: p.userMessage("x", undefined), signal: undefined, onText: () => {} };
    expect((await p.turn(req)).text).toBe("ok");
    expect(calls).toHaveLength(2);

    const authErr = new Anthropic.AuthenticationError(401, { type: "error", error: { type: "authentication_error", message: "bad key" } }, "bad key", new Headers());
    const { client: c2 } = fakeClient([authErr]);
    const p2 = new AnthropicProvider({ client: c2 });
    await expect(p2.turn(req)).rejects.toBeInstanceOf(ProviderError);
    await expect(new AnthropicProvider({ client: fakeClient([authErr]).client }).turn(req)).rejects.toThrow(/API key/);
  });
});
