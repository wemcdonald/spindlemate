import Anthropic from "@anthropic-ai/sdk";
import type { NativeMessage, Provider, ToolCall, ToolResult, TurnRequest, TurnResponse, TurnStop } from "./provider.js";
import { ProviderError } from "./provider.js";

export const DEFAULT_ANTHROPIC_MODEL = "claude-opus-5-5";
const FALLBACK_BETA = "server-side-fallback-2026-07-01";

export interface AnthropicProviderOptions {
  model?: string | undefined;
  /** Omit to use the SDK's default credential resolution (ANTHROPIC_API_KEY, auth token, `ant auth login` profile...). */
  apiKey?: string | undefined;
  baseUrl?: string | undefined;
  effort?: "low" | "medium" | "high" | "xhigh" | "max" | undefined;
  /** Server-side refusal fallbacks (`fallbacks: "default"`). Default on. */
  fallbacks?: boolean | undefined;
  maxTokens?: number | undefined;
  /** Injected client (tests). */
  client?: Anthropic | undefined;
}

type Params = Parameters<Anthropic["beta"]["messages"]["stream"]>[0];

/**
 * Claude via the Messages API (beta namespace, so server-side fallbacks can be enabled).
 * Frozen prefix (tools + system) carries a cache breakpoint; machine context rides in the user
 * turn, after it. Assistant content goes back into history unchanged (thinking blocks included).
 */
export class AnthropicProvider implements Provider {
  readonly id: string;
  private client: Anthropic;
  private model: string;

  constructor(private opts: AnthropicProviderOptions = {}) {
    this.model = opts.model ?? DEFAULT_ANTHROPIC_MODEL;
    this.id = `anthropic:${this.model}`;
    this.client =
      opts.client ??
      new Anthropic({
        ...(opts.apiKey !== undefined ? { apiKey: opts.apiKey } : {}),
        ...(opts.baseUrl !== undefined ? { baseURL: opts.baseUrl } : {}),
      });
  }

  userMessage(text: string, context: string | undefined): NativeMessage[] {
    const content: Anthropic.Beta.Messages.BetaTextBlockParam[] = [];
    if (context) content.push({ type: "text", text: context });
    content.push({ type: "text", text });
    return [{ role: "user", content } satisfies Anthropic.Beta.Messages.BetaMessageParam];
  }

  toolResults(results: ToolResult[]): NativeMessage[] {
    return [
      {
        role: "user",
        content: results.map((r) => ({ type: "tool_result" as const, tool_use_id: r.id, content: r.content, ...(r.isError ? { is_error: true } : {}) })),
      } satisfies Anthropic.Beta.Messages.BetaMessageParam,
    ];
  }

  /** The request body for a turn (exposed for tests). */
  buildParams(req: Pick<TurnRequest, "system" | "tools" | "history">): Params {
    const fallbacks = this.opts.fallbacks ?? true;
    return {
      model: this.model,
      max_tokens: this.opts.maxTokens ?? 64_000,
      // Thinking is always on for Opus 5.5; adaptive is the explicit equivalent of omitting it.
      thinking: { type: "adaptive" },
      output_config: { effort: this.opts.effort ?? "medium" },
      // Frozen prefix: tools render first, then this system block; its breakpoint caches both.
      system: [{ type: "text", text: req.system, cache_control: { type: "ephemeral" } }],
      tools: req.tools.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.inputSchema as Anthropic.Beta.Messages.BetaTool.InputSchema,
        eager_input_streaming: true,
      })),
      tool_choice: { type: "auto" },
      // Automatic breakpoint on the conversation so earlier turns are read from cache.
      cache_control: { type: "ephemeral" },
      messages: req.history as Anthropic.Beta.Messages.BetaMessageParam[],
      ...(fallbacks ? { betas: [FALLBACK_BETA], fallbacks: "default" as const } : {}),
    };
  }

  async turn(req: TurnRequest): Promise<TurnResponse> {
    const params = this.buildParams(req);
    let jsonRetries = 0;
    for (;;) {
      let text = "";
      const stream = this.client.beta.messages.stream(params, req.signal ? { signal: req.signal } : undefined);
      stream.on("text", (d) => {
        text += d;
        req.onText(d);
      });
      let message: Anthropic.Beta.Messages.BetaMessage;
      try {
        message = await stream.finalMessage();
      } catch (err) {
        if (err instanceof Anthropic.APIUserAbortError) throw new ProviderError("Cancelled", false);
        if (err instanceof Anthropic.AuthenticationError) throw new ProviderError("Anthropic rejected the API key (check AI settings or ANTHROPIC_API_KEY)", false);
        if (err instanceof Anthropic.RateLimitError) throw new ProviderError("Anthropic rate limit hit; try again shortly", true);
        if (err instanceof Anthropic.BadRequestError) throw new ProviderError(`Anthropic rejected the request: ${err.message}`, false);
        if (err instanceof Anthropic.APIError) throw new ProviderError(`Anthropic API error${err.status ? ` ${err.status}` : ""}: ${err.message}`, true);
        // Not an API error: an unparseable eager-streamed tool input or a dropped connection. Re-issue.
        if (req.signal?.aborted) throw new ProviderError("Cancelled", false);
        if (jsonRetries++ >= 2) throw new ProviderError(`Model response could not be read: ${err instanceof Error ? err.message : String(err)}`, true);
        continue;
      }
      return this.toResponse(message, text);
    }
  }

  private toResponse(message: Anthropic.Beta.Messages.BetaMessage, streamed: string): TurnResponse {
    const toolCalls: ToolCall[] = [];
    let text = "";
    for (const b of message.content) {
      if (b.type === "tool_use") toolCalls.push({ id: b.id, name: b.name, input: b.input });
      else if (b.type === "text") text += b.text;
    }
    let stop: TurnStop;
    let stopDetail: string | undefined;
    switch (message.stop_reason) {
      case "end_turn":
      case "stop_sequence":
        stop = "end_turn";
        break;
      case "tool_use":
        stop = "tool_use";
        break;
      case "max_tokens":
      case "model_context_window_exceeded":
        stop = "max_tokens";
        stopDetail = "The reply hit the token limit";
        break;
      case "refusal":
        stop = "refusal";
        stopDetail = message.stop_details?.explanation ?? `The model declined${message.stop_details?.category ? ` (${message.stop_details.category})` : ""}`;
        break;
      default:
        stop = toolCalls.length > 0 ? "tool_use" : "other";
        stopDetail = message.stop_reason ? `Stopped: ${message.stop_reason}` : undefined;
    }
    // Append the assistant content back unchanged (thinking and fallback blocks included).
    const assistant: Anthropic.Beta.Messages.BetaMessageParam = { role: "assistant", content: message.content };
    return { assistant: [assistant], text: text || streamed, toolCalls, stop, stopDetail };
  }
}
