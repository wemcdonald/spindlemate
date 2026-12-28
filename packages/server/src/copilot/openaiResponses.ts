import OpenAI from "openai";
import type { AiEffort } from "@spindlemate/protocol";
import type { NativeMessage, Provider, ToolCall, ToolResult, TurnRequest, TurnResponse, TurnStop } from "./provider.js";
import { dataUrl, type ImageInput } from "./images.js";
import { ProviderError } from "./provider.js";

export interface OpenAIResponsesOptions {
  model: string;
  /** Omit for api.openai.com. */
  baseUrl?: string | undefined;
  apiKey?: string | undefined;
  effort?: AiEffort | undefined;
  maxTokens?: number | undefined;
  /** Injected client (tests). */
  client?: Pick<OpenAI, "responses"> | undefined;
}

type Item = OpenAI.Responses.ResponseInputItem;
type Params = OpenAI.Responses.ResponseCreateParamsStreaming;

/** Older chat models that take no reasoning settings (they reject `reasoning`). */
export function openaiReasons(model: string): boolean {
  return !/^(?:gpt-4|gpt-3|chatgpt-)/.test(model);
}

/**
 * OpenAI via the Responses API (recent GPT models only take tools together with reasoning effort
 * there). Nothing is stored at OpenAI (`store: false`): history is the Responses input items, and
 * each turn's output items (reasoning with its encrypted content, function calls, messages) go back
 * in unchanged on the next request, so the model keeps its reasoning across tool calls.
 */
export class OpenAIResponsesProvider implements Provider {
  readonly id: string;
  private client: Pick<OpenAI, "responses">;

  constructor(private opts: OpenAIResponsesOptions) {
    this.id = `openai-responses:${opts.model}`;
    this.client =
      opts.client ??
      new OpenAI({
        // (third-party boundary: the SDK needs a string; without a key the request fails with a 401)
        apiKey: opts.apiKey ?? "",
        ...(opts.baseUrl !== undefined ? { baseURL: opts.baseUrl } : {}),
      });
  }

  userMessage(text: string, context: string | undefined, images: readonly ImageInput[] = []): NativeMessage[] {
    const all = [context, text].filter(Boolean).join("\n\n");
    if (images.length === 0) return [{ type: "message", role: "user", content: all } satisfies Item];
    return [
      {
        type: "message",
        role: "user",
        content: [...images.map((i) => ({ type: "input_image" as const, image_url: dataUrl(i), detail: "auto" as const })), ...(all ? [{ type: "input_text" as const, text: all }] : [])],
      } satisfies Item,
    ];
  }

  toolResults(results: ToolResult[]): NativeMessage[] {
    return results.map((r) => ({ type: "function_call_output", call_id: r.id, output: r.isError ? `ERROR: ${r.content}` : r.content }) satisfies Item);
  }

  /** The request body for a turn (exposed for tests). */
  buildParams(req: Pick<TurnRequest, "system" | "tools" | "history">): Params {
    const reasons = openaiReasons(this.opts.model);
    return {
      model: this.opts.model,
      instructions: req.system,
      input: req.history as Item[],
      tools: req.tools.map((t) => ({ type: "function", name: t.name, description: t.description, parameters: t.inputSchema as Record<string, unknown>, strict: false })),
      tool_choice: "auto",
      store: false,
      stream: true,
      ...(reasons ? { reasoning: { effort: this.opts.effort ?? "medium" }, include: ["reasoning.encrypted_content"] } : {}),
      ...(this.opts.maxTokens !== undefined ? { max_output_tokens: this.opts.maxTokens } : {}),
    };
  }

  async turn(req: TurnRequest): Promise<TurnResponse> {
    let text = "";
    let final: OpenAI.Responses.Response | undefined;
    try {
      const stream = await this.client.responses.create(this.buildParams(req), req.signal ? { signal: req.signal } : undefined);
      for await (const ev of stream) {
        if (ev.type === "response.output_text.delta") {
          text += ev.delta;
          req.onText(ev.delta);
        } else if (ev.type === "response.completed" || ev.type === "response.incomplete" || ev.type === "response.failed") {
          final = ev.response;
        } else if (ev.type === "error") {
          throw new ProviderError(`OpenAI error${ev.code ? ` (${ev.code})` : ""}: ${ev.message}`, true);
        }
      }
    } catch (err) {
      if (err instanceof ProviderError) throw err;
      if (err instanceof OpenAI.APIUserAbortError || req.signal?.aborted) throw new ProviderError("Cancelled", false);
      if (err instanceof OpenAI.AuthenticationError) throw new ProviderError("OpenAI rejected the API key (check AI settings or OPENAI_API_KEY)", false);
      if (err instanceof OpenAI.RateLimitError) throw new ProviderError("OpenAI rate limit hit; try again shortly", true);
      if (err instanceof OpenAI.BadRequestError) throw new ProviderError(`OpenAI rejected the request: ${err.message}`, false, true);
      if (err instanceof OpenAI.APIError) throw new ProviderError(`OpenAI API error${err.status ? ` ${err.status}` : ""}: ${err.message}`, true);
      throw new ProviderError(`OpenAI unreachable: ${err instanceof Error ? err.message : String(err)}`, true);
    }
    if (!final) throw new ProviderError("OpenAI's reply ended early; try again", true);
    if (final.status === "failed") throw new ProviderError(`OpenAI couldn't answer: ${final.error?.message ?? "the response failed"}`, true);
    return this.toResponse(final, text);
  }

  private toResponse(r: OpenAI.Responses.Response, streamed: string): TurnResponse {
    const toolCalls: ToolCall[] = [];
    let text = "";
    let refusal: string | undefined;
    const assistant: Item[] = [];
    for (const item of r.output) {
      if (item.type === "function_call") {
        let input: unknown;
        try {
          input = item.arguments ? JSON.parse(item.arguments) : {};
        } catch {
          input = { __invalid_json: item.arguments };
        }
        toolCalls.push({ id: item.call_id, name: item.name, input });
        assistant.push(item);
      } else if (item.type === "message") {
        for (const c of item.content) {
          if (c.type === "output_text") text += c.text;
          else if (c.type === "refusal") refusal = c.refusal;
        }
        assistant.push(item);
      } else if (item.type === "reasoning") {
        // with its encrypted_content: the next request carries the model's reasoning back in
        assistant.push(item);
      }
    }
    const incomplete = r.status === "incomplete" ? r.incomplete_details?.reason : undefined;
    let stop: TurnStop;
    let stopDetail: string | undefined;
    if (refusal !== undefined || incomplete === "content_filter") {
      stop = "refusal";
      stopDetail = refusal || "OpenAI filtered the reply";
    } else if (incomplete === "max_output_tokens") {
      stop = "max_tokens";
      stopDetail = "The reply hit the token limit";
    } else if (toolCalls.length) stop = "tool_use";
    else if (r.status === "completed") stop = "end_turn";
    else {
      stop = "other";
      stopDetail = incomplete ? `Stopped: ${incomplete}` : `Stopped: ${r.status ?? "unknown"}`;
    }
    return { assistant, text: text || streamed, toolCalls, stop, stopDetail };
  }
}
