import OpenAI from "openai";
import type { AiEffort } from "@spindlemate/protocol";
import type { NativeMessage, Provider, ToolCall, ToolResult, TurnRequest, TurnResponse, TurnStop } from "./provider.js";
import { dataUrl, type ImageInput } from "./images.js";
import { ProviderError } from "./provider.js";

/** Which OpenAI-compatible service: it decides the reasoning and max-tokens parameters. */
export type CompatFlavor = "google" | "xai" | "openrouter" | "custom";

export interface OpenAICompatibleOptions {
  /** default "custom": no reasoning parameter, `max_tokens` */
  flavor?: CompatFlavor | undefined;
  model: string;
  /** e.g. http://localhost:11434/v1 for Ollama, https://openrouter.ai/api/v1. Omit for api.openai.com. */
  baseUrl?: string | undefined;
  apiKey?: string | undefined;
  maxTokens?: number | undefined;
  effort?: AiEffort | undefined;
  client?: Pick<OpenAI, "chat"> | undefined;
}

type Msg = OpenAI.Chat.Completions.ChatCompletionMessageParam;
type Body = OpenAI.Chat.Completions.ChatCompletionCreateParamsStreaming;
/** OpenRouter's reasoning fields on deltas and assistant messages (not in the SDK's types). */
type ReasoningDetail = Record<string, unknown> & { index?: number; type?: string };
interface OpenRouterExtra {
  reasoning?: string | null;
  reasoning_details?: ReasoningDetail[] | null;
}
/** Gemini's thought signature rides on tool calls (`extra_content.google.thought_signature`) and must come back. */
interface ToolCallExtra {
  extra_content?: Record<string, unknown>;
}

/**
 * The reasoning parameters a flavor takes for an effort, merged into the request body.
 * Google: `reasoning_effort` low/medium/high. xAI: `reasoning_effort` low/high, only on the models
 * that take it (grok-3-mini; grok-4 rejects it). OpenRouter: `reasoning: { effort }`. Custom: none.
 */
export function reasoningParams(flavor: CompatFlavor, model: string, effort: AiEffort | undefined): Record<string, unknown> {
  const e = effort ?? "medium";
  switch (flavor) {
    case "google":
      return { reasoning_effort: e === "low" || e === "medium" ? e : "high" };
    case "xai":
      return /^grok-3-mini/.test(model) ? { reasoning_effort: e === "low" || e === "medium" ? "low" : "high" } : {};
    case "openrouter":
      return { reasoning: { effort: e === "max" ? "xhigh" : e } };
    case "custom":
      return {};
  }
}

/** The reply-length parameter a flavor takes. */
export function maxTokensParam(flavor: CompatFlavor, n: number | undefined): Record<string, number> {
  if (n === undefined) return {};
  return flavor === "xai" ? { max_completion_tokens: n } : { max_tokens: n };
}

/** Streamed reasoning details, merged by index: text-like fields concatenate, the rest keep the latest. */
function mergeDetails(into: ReasoningDetail[], parts: readonly ReasoningDetail[]): void {
  for (const d of parts) {
    const at = d.index !== undefined ? into.findIndex((x) => x.index === d.index) : -1;
    if (at < 0) {
      into.push({ ...d });
      continue;
    }
    const cur = into[at]!;
    for (const [k, v] of Object.entries(d)) {
      if ((k === "text" || k === "summary" || k === "data") && typeof v === "string" && typeof cur[k] === "string") cur[k] = (cur[k] as string) + v;
      else if (v !== undefined && v !== null) cur[k] = v;
    }
  }
}

/** Any OpenAI-compatible chat.completions endpoint with function tools (Gemini, xAI, OpenRouter, Ollama, llama.cpp...). */
export class OpenAICompatibleProvider implements Provider {
  readonly id: string;
  private client: Pick<OpenAI, "chat">;
  private flavor: CompatFlavor;

  constructor(private opts: OpenAICompatibleOptions) {
    this.flavor = opts.flavor ?? "custom";
    this.id = `${this.flavor}:${opts.baseUrl ?? "default"}:${opts.model}`;
    this.client =
      opts.client ??
      new OpenAI({
        // Local servers usually ignore the key, but the SDK requires one (third-party boundary).
        apiKey: opts.apiKey ?? "not-needed",
        ...(opts.baseUrl !== undefined ? { baseURL: opts.baseUrl } : {}),
      });
  }

  userMessage(text: string, context: string | undefined, images: readonly ImageInput[] = []): NativeMessage[] {
    const all = [context, text].filter(Boolean).join("\n\n");
    if (images.length === 0) return [{ role: "user", content: all } satisfies Msg];
    return [
      {
        role: "user",
        content: [...images.map((i) => ({ type: "image_url" as const, image_url: { url: dataUrl(i) } })), ...(all ? [{ type: "text" as const, text: all }] : [])],
      } satisfies Msg,
    ];
  }

  toolResults(results: ToolResult[]): NativeMessage[] {
    return results.map((r) => ({ role: "tool", tool_call_id: r.id, content: r.isError ? `ERROR: ${r.content}` : r.content }) satisfies Msg);
  }

  /** The request body for a turn (exposed for tests). */
  buildParams(req: Pick<TurnRequest, "system" | "tools" | "history">): Body {
    const tools: OpenAI.Chat.Completions.ChatCompletionTool[] = req.tools.map((t) => ({
      type: "function",
      function: { name: t.name, description: t.description, parameters: t.inputSchema as Record<string, unknown> },
    }));
    return {
      model: this.opts.model,
      messages: [{ role: "system", content: req.system }, ...(req.history as Msg[])],
      tools,
      tool_choice: "auto",
      stream: true,
      ...maxTokensParam(this.flavor, this.opts.maxTokens),
      ...reasoningParams(this.flavor, this.opts.model, this.opts.effort),
    } as Body;
  }

  async turn(req: TurnRequest): Promise<TurnResponse> {
    let text = "";
    let reasoning = "";
    const details: ReasoningDetail[] = [];
    const calls: { id: string; name: string; args: string; extra: Record<string, unknown> | undefined }[] = [];
    let finish: string | null = null;
    try {
      const stream = await this.client.chat.completions.create(this.buildParams(req), req.signal ? { signal: req.signal } : undefined);
      for await (const chunk of stream) {
        const choice = chunk.choices[0];
        if (!choice) continue;
        const d = choice.delta as typeof choice.delta & OpenRouterExtra;
        if (d.content) {
          text += d.content;
          req.onText(d.content);
        }
        if (typeof d.reasoning === "string") reasoning += d.reasoning;
        if (Array.isArray(d.reasoning_details)) mergeDetails(details, d.reasoning_details);
        for (const tc of (d.tool_calls ?? []) as (NonNullable<typeof d.tool_calls>[number] & ToolCallExtra)[]) {
          const slot = (calls[tc.index] ??= { id: "", name: "", args: "", extra: undefined });
          if (tc.id) slot.id = tc.id;
          if (tc.function?.name) slot.name += tc.function.name;
          if (tc.function?.arguments) slot.args += tc.function.arguments;
          if (tc.extra_content) slot.extra = { ...slot.extra, ...tc.extra_content };
        }
        if (choice.finish_reason) finish = choice.finish_reason;
      }
    } catch (err) {
      if (err instanceof OpenAI.APIUserAbortError || req.signal?.aborted) throw new ProviderError("Cancelled", false);
      if (err instanceof OpenAI.AuthenticationError) throw new ProviderError("The AI endpoint rejected the API key", false);
      if (err instanceof OpenAI.APIError) {
        // A model that can't see answers a photo with 400, 404 or (local servers) 500.
        const refused = err.status !== undefined && ![401, 403, 408, 429, 502, 503, 504].includes(err.status);
        throw new ProviderError(`AI endpoint error${err.status ? ` ${err.status}` : ""}: ${err.message}`, true, refused);
      }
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
    const named = calls.filter((x) => x.name);
    // OpenRouter: the reasoning goes back unchanged with the tool results; Gemini: the thought signature.
    const assistant: Msg & OpenRouterExtra = {
      role: "assistant",
      content: text || null,
      ...(toolCalls.length
        ? {
            tool_calls: toolCalls.map((c, i) => ({
              id: c.id,
              type: "function" as const,
              function: { name: c.name, arguments: named[i]?.args || "{}" },
              ...(named[i]?.extra ? { extra_content: named[i].extra } : {}),
            })),
          }
        : {}),
      ...(reasoning ? { reasoning } : {}),
      ...(details.length ? { reasoning_details: details } : {}),
    };
    const stop: TurnStop = finish === "length" ? "max_tokens" : finish === "content_filter" ? "refusal" : toolCalls.length ? "tool_use" : finish === "stop" || finish === null ? "end_turn" : "other";
    return { assistant: [assistant], text, toolCalls, stop, stopDetail: stop === "refusal" ? "The endpoint filtered the reply" : stop === "max_tokens" ? "The reply hit the token limit" : undefined };
  }
}
