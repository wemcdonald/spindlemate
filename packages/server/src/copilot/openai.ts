import OpenAI from "openai";
import type { NativeMessage, Provider, ToolCall, ToolResult, TurnRequest, TurnResponse, TurnStop } from "./provider.js";
import { ProviderError } from "./provider.js";

export interface OpenAICompatibleOptions {
  model: string;
  /** e.g. http://localhost:11434/v1 for Ollama, https://openrouter.ai/api/v1. Omit for api.openai.com. */
  baseUrl?: string | undefined;
  apiKey?: string | undefined;
  maxTokens?: number | undefined;
  client?: OpenAI | undefined;
}

type Msg = OpenAI.Chat.Completions.ChatCompletionMessageParam;

/** Any OpenAI-compatible chat.completions endpoint with function tools (OpenAI, OpenRouter, Ollama, llama.cpp...). */
export class OpenAICompatibleProvider implements Provider {
  readonly id: string;
  private client: OpenAI;

  constructor(private opts: OpenAICompatibleOptions) {
    this.id = `openai:${opts.baseUrl ?? "default"}:${opts.model}`;
    this.client =
      opts.client ??
      new OpenAI({
        // Local servers usually ignore the key, but the SDK requires one (third-party boundary).
        apiKey: opts.apiKey ?? process.env["OPENAI_API_KEY"] ?? "not-needed",
        ...(opts.baseUrl !== undefined ? { baseURL: opts.baseUrl } : {}),
      });
  }

  userMessage(text: string, context: string | undefined): NativeMessage[] {
    return [{ role: "user", content: context ? `${context}\n\n${text}` : text } satisfies Msg];
  }

  toolResults(results: ToolResult[]): NativeMessage[] {
    return results.map((r) => ({ role: "tool", tool_call_id: r.id, content: r.isError ? `ERROR: ${r.content}` : r.content }) satisfies Msg);
  }

  async turn(req: TurnRequest): Promise<TurnResponse> {
    const tools: OpenAI.Chat.Completions.ChatCompletionTool[] = req.tools.map((t) => ({
      type: "function",
      function: { name: t.name, description: t.description, parameters: t.inputSchema },
    }));
    let text = "";
    const calls: { id: string; name: string; args: string }[] = [];
    let finish: string | null = null;
    try {
      const stream = await this.client.chat.completions.create(
        {
          model: this.opts.model,
          messages: [{ role: "system", content: req.system }, ...(req.history as Msg[])],
          tools,
          tool_choice: "auto",
          stream: true,
          ...(this.opts.maxTokens !== undefined ? { max_tokens: this.opts.maxTokens } : {}),
        },
        req.signal ? { signal: req.signal } : undefined,
      );
      for await (const chunk of stream) {
        const choice = chunk.choices[0];
        if (!choice) continue;
        const d = choice.delta;
        if (d.content) {
          text += d.content;
          req.onText(d.content);
        }
        for (const tc of d.tool_calls ?? []) {
          const slot = (calls[tc.index] ??= { id: "", name: "", args: "" });
          if (tc.id) slot.id = tc.id;
          if (tc.function?.name) slot.name += tc.function.name;
          if (tc.function?.arguments) slot.args += tc.function.arguments;
        }
        if (choice.finish_reason) finish = choice.finish_reason;
      }
    } catch (err) {
      if (err instanceof OpenAI.APIUserAbortError || req.signal?.aborted) throw new ProviderError("Cancelled", false);
      if (err instanceof OpenAI.AuthenticationError) throw new ProviderError("The AI endpoint rejected the API key", false);
      if (err instanceof OpenAI.APIError) throw new ProviderError(`AI endpoint error${err.status ? ` ${err.status}` : ""}: ${err.message}`, true);
      throw new ProviderError(`AI endpoint unreachable: ${err instanceof Error ? err.message : String(err)}`, true);
    }
    const toolCalls: ToolCall[] = calls
      .filter((c) => c.name)
      .map((c, i) => {
        let input: unknown;
        try {
          input = c.args ? JSON.parse(c.args) : {};
        } catch {
          input = { __invalid_json: c.args };
        }
        return { id: c.id || `call_${i}`, name: c.name, input };
      });
    const assistant: Msg = {
      role: "assistant",
      content: text || null,
      ...(toolCalls.length
        ? { tool_calls: toolCalls.map((c, i) => ({ id: c.id, type: "function" as const, function: { name: c.name, arguments: calls.filter((x) => x.name)[i]?.args || "{}" } })) }
        : {}),
    };
    const stop: TurnStop = finish === "length" ? "max_tokens" : finish === "content_filter" ? "refusal" : toolCalls.length ? "tool_use" : finish === "stop" || finish === null ? "end_turn" : "other";
    return { assistant: [assistant], text, toolCalls, stop, stopDetail: stop === "refusal" ? "The endpoint filtered the reply" : stop === "max_tokens" ? "The reply hit the token limit" : undefined };
  }
}
