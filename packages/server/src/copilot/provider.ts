/**
 * Provider-agnostic turn runner. Conversation history is provider-native and opaque to the
 * copilot: each provider builds its own message objects and the copilot stores them verbatim,
 * so Anthropic thinking blocks round-trip unchanged. Switching provider starts a new conversation.
 */
import type { AiAccess, AiEffort, AiProvider } from "@spindlemate/protocol";
import type { ImageInput } from "./images.js";
import type { ToolSpec } from "./tools.js";

/** One provider-native history entry (Anthropic MessageParam, OpenAI ChatCompletionMessageParam...). */
export type NativeMessage = unknown;

export interface ToolCall {
  id: string;
  name: string;
  /** Parsed JSON input as the model produced it. Not validated yet. */
  input: unknown;
}

export interface ToolResult {
  id: string;
  content: string;
  isError: boolean;
}

export type TurnStop = "end_turn" | "tool_use" | "max_tokens" | "refusal" | "other";

export interface TurnRequest {
  system: string;
  tools: ToolSpec[];
  history: readonly NativeMessage[];
  signal: AbortSignal | undefined;
  onText: (delta: string) => void;
  /** The conversation this turn belongs to (subscription CLIs bind their tool session to it). */
  conversationId?: string | undefined;
  /**
   * Subscription CLIs run the whole tool loop inside one turn: they call the copilot's tools
   * through this (over MCP), with the same checks and chat events as the copilot's own loop.
   */
  callTool?: ((name: string, input: unknown) => Promise<Pick<ToolResult, "content" | "isError">>) | undefined;
}

export interface TurnResponse {
  /** Native assistant message(s) to append to history unchanged. */
  assistant: NativeMessage[];
  /** Visible assistant text (concatenated). */
  text: string;
  toolCalls: ToolCall[];
  stop: TurnStop;
  /** Human-readable detail for refusals and odd stops. */
  stopDetail: string | undefined;
  /** The provider summarized earlier turns this time (server-side compaction). */
  compacted?: boolean | undefined;
  /** Earlier thinking blocks the API left out because the prompt or history before them changed. Should be 0. */
  droppedThinking?: number | undefined;
}

export interface Provider {
  /** Stable identity, e.g. "anthropic:claude-opus-5-5". Conversations are tied to it. */
  readonly id: string;
  /**
   * Native user message(s). `context` is the volatile machine-context block, placed after the cached
   * prefix. `text` may be empty when there are images.
   */
  userMessage(text: string, context: string | undefined, images?: readonly ImageInput[]): NativeMessage[];
  /** Native message(s) carrying tool results for the previous assistant turn. */
  toolResults(results: ToolResult[]): NativeMessage[];
  turn(req: TurnRequest): Promise<TurnResponse>;
}

/** The settings one provider runs with (resolved: a concrete model, the key in use). */
export interface AiSettings {
  provider: AiProvider;
  /** Anthropic, OpenAI: "subscription" runs through the provider's CLI. Default "key". */
  access?: AiAccess;
  model: string | undefined;
  baseUrl: string | undefined;
  apiKey: string | undefined;
  /** Default "medium". Each provider maps it to its own levels. */
  effort?: AiEffort;
  /** Anthropic only: server-side refusal fallbacks. Default on. */
  fallbacks?: boolean;
  maxTokens?: number;
}

export class ProviderError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    /** The provider refused what was sent (not the key, a limit or an outage): the same history fails again. */
    readonly rejected = false,
  ) {
    super(message);
  }
}
