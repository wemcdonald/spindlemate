/**
 * Provider-agnostic turn runner. Conversation history is provider-native and opaque to the
 * copilot: each provider builds its own message objects and the copilot stores them verbatim,
 * so Anthropic thinking blocks round-trip unchanged. Switching provider starts a new conversation.
 */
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
}

export interface Provider {
  /** Stable identity, e.g. "anthropic:claude-opus-5-5". Conversations are tied to it. */
  readonly id: string;
  /** Native user message(s). `context` is the volatile machine-context block, placed after the cached prefix. */
  userMessage(text: string, context: string | undefined): NativeMessage[];
  /** Native message(s) carrying tool results for the previous assistant turn. */
  toolResults(results: ToolResult[]): NativeMessage[];
  turn(req: TurnRequest): Promise<TurnResponse>;
}

/** AI backend settings (settings.ts, being built by another agent, provides `ai`). */
export interface AiSettings {
  provider: "anthropic" | "openai";
  model: string | undefined;
  baseUrl: string | undefined;
  apiKey: string | undefined;
  /** Anthropic only. Default "medium". */
  effort?: "low" | "medium" | "high" | "xhigh" | "max";
  /** Anthropic only: server-side refusal fallbacks. Default on. */
  fallbacks?: boolean;
  maxTokens?: number;
}

export class ProviderError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
  }
}
