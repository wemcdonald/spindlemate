/**
 * "Claude subscription": one copilot turn is one headless Claude Code run (`claude -p`) signed in
 * with Will's own Claude plan. Built-in tools are off; the copilot's tools come over MCP from the
 * controller, so the safety checks, plan approval and the AI lock stay on the server. The CLI
 * keeps the transcript; we keep its session id and resume it next turn.
 */
import { chmodSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import type { ImageInput } from "../images.js";
import { ProviderError, type NativeMessage, type Provider, type ToolResult, type TurnRequest, type TurnResponse, type TurnStop } from "../provider.js";
import { cliSystem, openTools, pendingTurn, userMessage, workDirFor, type CliNative, type CliProviderOptions } from "./base.js";
import { BRIDGE_SERVER_NAME } from "./mcpBridge.js";
import { CliSpawnError, clockAt, cliEnv, firstLine, resolveCli, runJsonl, type RunResult } from "./process.js";

export const CLAUDE_NOT_SIGNED_IN = "Claude Code isn't signed in: run `claude` once and sign in.";
export const CLAUDE_NOT_FOUND = "Claude Code isn't installed on the server (no `claude` on its PATH; set CLAUDE_BIN to its path).";

/** The flags of one turn. Exported for tests. */
export function claudeArgs(o: { system: string; model: string | undefined; effort: string | undefined; sessionId: string | undefined; mcpConfig: string | undefined; images?: boolean }): string[] {
  return [
    "-p",
    "--output-format", "stream-json",
    // photos only fit in a stream-json user message; plain text stays plain
    ...(o.images ? ["--input-format", "stream-json"] : []),
    "--verbose",
    "--include-partial-messages",
    // no built-in tools (Bash, Read, Edit, Agent...): only the controller's MCP tools exist
    "--tools", "",
    "--strict-mcp-config",
    ...(o.mcpConfig ? ["--mcp-config", o.mcpConfig, "--allowedTools", `mcp__${BRIDGE_SERVER_NAME}`] : []),
    // allowed tools run without asking; anything else is refused, never prompted
    "--permission-mode", "dontAsk",
    // none of Will's user/project settings: no hooks, plugins, CLAUDE.md or MCP servers of his
    "--setting-sources", "",
    "--disable-slash-commands",
    "--no-chrome",
    "--system-prompt", o.system,
    // the part brief can change between turns: send the current prompt each time
    "--system-prompt-snapshot", "off",
    ...(o.model ? ["--model", o.model] : []),
    ...(o.effort ? ["--effort", o.effort] : []),
    ...(o.sessionId ? ["--resume", o.sessionId] : []),
  ];
}

/** What goes to stdin: the prompt, or with photos one stream-json user message. */
export function claudeStdin(prompt: string, images: readonly ImageInput[]): string {
  if (images.length === 0) return prompt;
  const content = [...images.map((i) => ({ type: "image", source: { type: "base64", media_type: i.mediaType, data: i.data } })), ...(prompt ? [{ type: "text", text: prompt }] : [])];
  return `${JSON.stringify({ type: "user", message: { role: "user", content } })}\n`;
}

export interface ClaudeOutcome {
  sessionId: string | undefined;
  text: string;
  stop: TurnStop;
  /** plain-words failure, when the turn failed */
  error: string | undefined;
}

/** Reads Claude Code's stream-json events. Text deltas go to `onText` as they arrive. */
export class ClaudeStream {
  sessionId: string | undefined;
  private segments: string[] = [];
  private current = "";
  /** text deltas arrived for the current message (its assistant events repeat that text) */
  private deltas = false;
  private result: Record<string, unknown> | undefined;
  private limitResetsAt: number | undefined;
  private mcpFailed = false;

  constructor(
    private readonly onText: (t: string) => void,
    private readonly model: string | undefined,
  ) {}

  push(e: Record<string, unknown>): void {
    if (typeof e["session_id"] === "string") this.sessionId = e["session_id"];
    switch (e["type"]) {
      case "system":
        if (e["subtype"] === "init" && Array.isArray(e["mcp_servers"])) {
          const ours = (e["mcp_servers"] as { name?: unknown; status?: unknown }[]).find((s) => s.name === BRIDGE_SERVER_NAME);
          if (ours && ours.status !== "connected") this.mcpFailed = true;
        }
        return;
      case "stream_event": {
        const ev = e["event"] as { type?: string; delta?: { type?: string; text?: string } } | undefined;
        if (ev?.type === "message_start") {
          this.deltas = false;
          this.endSegment();
        } else if (ev?.type === "content_block_delta" && ev.delta?.type === "text_delta" && typeof ev.delta.text === "string") {
          this.deltas = true;
          this.current += ev.delta.text;
          this.onText(ev.delta.text);
        } else if (ev?.type === "content_block_stop") this.endSegment();
        return;
      }
      case "assistant": {
        // without partial messages (or a message we saw no deltas for): take the whole text
        const m = e["message"] as { content?: { type?: string; text?: string }[] } | undefined;
        if (this.deltas) return;
        for (const b of m?.content ?? []) {
          if (b.type === "text" && typeof b.text === "string" && b.text) {
            this.endSegment();
            this.segments.push(b.text);
            this.onText(b.text);
          }
        }
        return;
      }
      case "rate_limit_event": {
        const info = e["rate_limit_info"] as { status?: string; resetsAt?: number } | undefined;
        if (info?.status === "rejected" && typeof info.resetsAt === "number") this.limitResetsAt = info.resetsAt;
        return;
      }
      case "result":
        this.result = e;
        return;
    }
  }

  private endSegment(): void {
    if (this.current) this.segments.push(this.current);
    this.current = "";
  }

  get text(): string {
    this.endSegment();
    return this.segments.join("\n\n");
  }

  /** The turn's outcome once the process has exited. */
  finish(run: Pick<RunResult, "code" | "stderr">): ClaudeOutcome {
    const text = this.text;
    const r = this.result;
    const base = { sessionId: this.sessionId, text };
    if (r && r["is_error"] !== true && r["subtype"] === "success") {
      const sr = r["stop_reason"];
      const stop: TurnStop = sr === "max_tokens" ? "max_tokens" : sr === "refusal" ? "refusal" : "end_turn";
      return { ...base, stop, error: undefined };
    }
    const detail = [typeof r?.["result"] === "string" ? r["result"] : "", Array.isArray(r?.["errors"]) ? (r["errors"] as unknown[]).join("\n") : "", run.stderr].filter(Boolean).join("\n");
    return { ...base, stop: "other", error: claudeError(detail, { status: r?.["api_error_status"], resetsAt: this.limitResetsAt, model: this.model, mcpFailed: this.mcpFailed, code: run.code, subtype: r?.["subtype"] }) };
  }
}

/** Claude Code's failures in plain words. */
export function claudeError(detail: string, o: { status?: unknown; resetsAt?: number | undefined; model?: string | undefined; mcpFailed?: boolean; code?: number | null; subtype?: unknown }): string {
  const d = detail.toLowerCase();
  if (o.status === 401 || /not logged in|please run \/login|\/login|invalid api key|oauth token|authentication_error|unauthorized|credentials/.test(d)) return CLAUDE_NOT_SIGNED_IN;
  if (o.resetsAt !== undefined) return `Your Claude plan's limit is reached until ${clockAt(o.resetsAt)}.`;
  if (o.status === 429 || /usage limit|limit reached|hit your limit|rate.?limit|out of (extra )?usage/.test(d)) {
    const at = /resets?(?: at)? ([0-9]{1,2}(?::[0-9]{2})?\s*(?:am|pm)?)/i.exec(detail) ?? /\|(\d{10,13})\b/.exec(detail);
    const when = at?.[1] ? (/^\d{10,13}$/.test(at[1]) ? clockAt(Number(at[1])) : at[1].trim()) : undefined;
    return when ? `Your Claude plan's limit is reached until ${when}.` : "Your Claude plan's limit is reached; try again later.";
  }
  if (o.status === 404 || /model.*(not found|not available|invalid|does not exist|isn't available)|not_found_error/.test(d)) return `Claude Code can't use the model ${o.model ?? "(default)"} with this plan. Pick another in Settings → Copilot.`;
  if (/no conversation found|session.*not found/.test(d)) return "Claude Code lost this conversation's session. Start a new conversation.";
  if (o.mcpFailed) return "Claude Code couldn't reach the controller's copilot tools.";
  if (o.subtype === "error_max_turns") return "Claude Code stopped: too many steps in one turn.";
  const line = firstLine(detail);
  return line ? `Claude Code stopped: ${line}` : `Claude Code stopped without an answer (exit ${o.code ?? "signal"}).`;
}

export class ClaudeCodeProvider implements Provider {
  readonly id: string;

  constructor(private readonly o: CliProviderOptions) {
    this.id = `claude-code:${o.model ?? "default"}`;
  }

  userMessage(text: string, context: string | undefined, images?: readonly ImageInput[]): NativeMessage[] {
    return userMessage(text, context, images);
  }

  /** The CLI runs the tools itself; nothing to add. */
  toolResults(_results: ToolResult[]): NativeMessage[] {
    return [];
  }

  async turn(req: TurnRequest): Promise<TurnResponse> {
    const env = this.o.deps.env ?? process.env;
    const bin = resolveCli("claude", env);
    if (!bin) throw new ProviderError(CLAUDE_NOT_FOUND, false);
    const { sessionId, prompt, images } = pendingTurn(req.history, "claude");
    if (!prompt && images.length === 0) throw new ProviderError("Nothing to send.", false);
    const cwd = workDirFor(this.o.deps, "claude");
    const session = await openTools(this.o.deps, req);
    // the turn's token sits in a private file for the turn only (not on the command line)
    const mcpConfig = session ? join(cwd, `.mcp-${randomBytes(6).toString("hex")}.json`) : undefined;
    const stream = new ClaudeStream(req.onText, this.o.model);
    try {
      if (session && mcpConfig) {
        writeFileSync(mcpConfig, JSON.stringify({ mcpServers: { [BRIDGE_SERVER_NAME]: { type: "http", url: session.url, headers: { Authorization: `Bearer ${session.token}` } } } }), { mode: 0o600 });
        chmodSync(mcpConfig, 0o600);
      }
      const run = await runJsonl({
        bin,
        args: claudeArgs({ system: cliSystem(req.system, session !== undefined), model: this.o.model, effort: this.o.effort, sessionId, mcpConfig, images: images.length > 0 }),
        cwd,
        // long tools (part_run) may take minutes; the default MCP timeout is shorter
        env: cliEnv(env, { MCP_TOOL_TIMEOUT: "900000", DISABLE_AUTOUPDATER: "1" }),
        stdin: claudeStdin(prompt, images),
        signal: req.signal,
        onEvent: (e) => stream.push(e),
      });
      if (run.aborted || req.signal?.aborted) throw new ProviderError("Cancelled", false);
      const out = stream.finish(run);
      if (out.error) throw new ProviderError(out.error, false);
      const reply: CliNative = { role: "assistant", cli: "claude", sessionId: out.sessionId ?? sessionId, text: out.text };
      return { assistant: [reply], text: out.text, toolCalls: [], stop: out.stop, stopDetail: undefined };
    } catch (e) {
      if (e instanceof CliSpawnError) throw new ProviderError(e.code === "ENOENT" ? CLAUDE_NOT_FOUND : `Couldn't start Claude Code: ${e.message}`, false);
      throw e;
    } finally {
      session?.close();
      if (mcpConfig) rmSync(mcpConfig, { force: true });
    }
  }
}
