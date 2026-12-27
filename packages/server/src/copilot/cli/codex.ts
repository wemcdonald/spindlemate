/**
 * "ChatGPT subscription": one copilot turn is one `codex exec --json` run signed in with Will's
 * ChatGPT plan. The copilot's tools come over MCP from the controller; Codex's shell is off, its
 * sandbox read-only, and it runs in an empty scratch directory without Will's config.toml.
 * The thread id is kept in the conversation and resumed next turn.
 */
import { randomBytes } from "node:crypto";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cliReadGuardProfile } from "../../projects/codeTools.js";
import type { ImageInput } from "../images.js";
import { ProviderError, type NativeMessage, type Provider, type ToolResult, type TurnRequest, type TurnResponse } from "../provider.js";
import { cliSystem, openTools, pendingTurn, userMessage, workDirFor, type CliNative, type CliProviderOptions } from "./base.js";
import { BRIDGE_SERVER_NAME } from "./mcpBridge.js";
import { CliSpawnError, cliEnv, firstLine, resolveCli, runJsonl, type RunResult } from "./process.js";

export const CODEX_NOT_SIGNED_IN = "Codex isn't signed in: run `codex login` once and sign in with ChatGPT.";
export const CODEX_NOT_FOUND = "Codex isn't installed on the server (no `codex` on its PATH; set CODEX_BIN to its path).";
/** The environment variable that carries the turn's MCP token to Codex (never the command line). */
export const CODEX_TOKEN_ENV = "MAKERA_COPILOT_TOKEN";

/** Codex features that would give it tools of its own, or Will's setup. */
const DISABLED_FEATURES = ["shell_tool", "unified_exec", "apps", "plugins", "hooks", "multi_agent", "multi_agent_v2", "browser_use", "computer_use", "in_app_browser", "image_generation", "goals", "sleep_tool", "view_image", "memories"];

const toml = (v: string) => JSON.stringify(v); // a JSON string is a valid TOML basic string

/** The flags of one turn. Exported for tests. */
export function codexArgs(o: { system: string; model: string | undefined; effort: string | undefined; sessionId: string | undefined; mcpUrl: string | undefined; images?: readonly string[] }): string[] {
  const c = (k: string, v: string) => ["-c", `${k}=${v}`];
  return [
    "exec",
    "--json",
    "--skip-git-repo-check",
    // not Will's ~/.codex/config.toml (its MCP servers, profiles, hooks) or his execpolicy rules
    "--ignore-user-config",
    "--ignore-rules",
    "--color", "never",
    ...(o.model ? ["-m", o.model] : []),
    ...c("sandbox_mode", toml("read-only")),
    ...c("approval_policy", toml("never")),
    ...c("web_search", toml("disabled")),
    ...c("project_doc_max_bytes", "0"),
    ...c("skills.include_instructions", "false"),
    ...c("include_environment_context", "false"),
    ...DISABLED_FEATURES.flatMap((f) => ["--disable", f]),
    ...(o.effort ? c("model_reasoning_effort", toml(o.effort)) : []),
    ...c("developer_instructions", toml(o.system)),
    ...(o.mcpUrl
      ? [
          ...c(`mcp_servers.${BRIDGE_SERVER_NAME}.url`, toml(o.mcpUrl)),
          ...c(`mcp_servers.${BRIDGE_SERVER_NAME}.bearer_token_env_var`, toml(CODEX_TOKEN_ENV)),
          ...c(`mcp_servers.${BRIDGE_SERVER_NAME}.tool_timeout_sec`, "900"),
          ...c(`mcp_servers.${BRIDGE_SERVER_NAME}.default_tools_approval_mode`, toml("approve")),
        ]
      : []),
    // after `resume`, which takes its own --image; the "=" keeps it from swallowing the "-"
    ...(o.sessionId ? ["resume", o.sessionId] : []),
    ...(o.images ?? []).map((f) => `--image=${f}`),
    "-",
  ];
}

export interface CodexOutcome {
  sessionId: string | undefined;
  text: string;
  error: string | undefined;
}

/** Reads `codex exec --json` events. Codex sends whole messages, not deltas. */
export class CodexStream {
  sessionId: string | undefined;
  private texts: string[] = [];
  private failed: string | undefined;
  private lastError: string | undefined;
  private completed = false;

  constructor(
    private readonly onText: (t: string) => void,
    private readonly model: string | undefined,
  ) {}

  push(e: Record<string, unknown>): void {
    switch (e["type"]) {
      case "thread.started":
        if (typeof e["thread_id"] === "string") this.sessionId = e["thread_id"];
        return;
      case "item.completed": {
        const item = e["item"] as { type?: string; text?: unknown; message?: unknown } | undefined;
        if (item?.type === "agent_message" && typeof item.text === "string" && item.text.trim()) {
          const t = item.text.trim();
          this.onText(this.texts.length ? `\n\n${t}` : t);
          this.texts.push(t);
        }
        // item type "error" is a warning (a config note); not fatal
        return;
      }
      case "error":
        if (typeof e["message"] === "string") this.lastError = e["message"];
        return;
      case "turn.failed": {
        const err = e["error"] as { message?: unknown } | undefined;
        this.failed = typeof err?.message === "string" ? err.message : (this.lastError ?? "turn failed");
        return;
      }
      case "turn.completed":
        this.completed = true;
        return;
    }
  }

  get text(): string {
    return this.texts.join("\n\n");
  }

  finish(run: Pick<RunResult, "code" | "stderr">): CodexOutcome {
    const base = { sessionId: this.sessionId, text: this.text };
    if (this.completed && !this.failed) return { ...base, error: undefined };
    const detail = [this.failed ?? "", this.lastError ?? "", run.stderr].filter(Boolean).join("\n");
    return { ...base, error: codexError(detail, this.model, run.code) };
  }
}

/** Codex's failures in plain words. */
export function codexError(detail: string, model: string | undefined, code: number | null | undefined): string {
  const d = detail.toLowerCase();
  if (/usage limit|rate.?limit|429|quota|too many requests/.test(d)) {
    const at = /try again (?:at|in) ([^.\n]+)/i.exec(detail);
    return at?.[1] ? `Your ChatGPT plan's limit is reached until ${at[1].trim()}.` : "Your ChatGPT plan's limit is reached; try again later.";
  }
  if (/not logged in|login|log in|sign in|unauthorized|401|authentication|refresh token|access token/.test(d)) return CODEX_NOT_SIGNED_IN;
  if (/model.*(not supported|does not exist|not found|unsupported|not available)/.test(d)) return `Codex can't use the model ${model ?? "(default)"} with a ChatGPT plan. Pick another in Settings → Copilot.`;
  if (/no (rollout|session|thread) found|thread.*not found/.test(d)) return "Codex lost this conversation's session. Start a new conversation.";
  const line = firstLine(detail);
  return line ? `Codex stopped: ${line}` : `Codex stopped without an answer (exit ${code ?? "signal"}).`;
}

export class CodexProvider implements Provider {
  readonly id: string;

  constructor(private readonly o: CliProviderOptions) {
    this.id = `codex:${o.model ?? "default"}`;
  }

  userMessage(text: string, context: string | undefined, images?: readonly ImageInput[]): NativeMessage[] {
    return userMessage(text, context, images);
  }

  toolResults(_results: ToolResult[]): NativeMessage[] {
    return [];
  }

  async turn(req: TurnRequest): Promise<TurnResponse> {
    const env = this.o.deps.env ?? process.env;
    const bin = resolveCli("codex", env);
    if (!bin) throw new ProviderError(CODEX_NOT_FOUND, false);
    const { sessionId, prompt, images } = pendingTurn(req.history, "codex");
    if (!prompt && images.length === 0) throw new ProviderError("Nothing to send.", false);
    const cwd = workDirFor(this.o.deps, "codex");
    const session = await openTools(this.o.deps, req);
    const stream = new CodexStream(req.onText, this.o.model);
    // Codex takes photos as files: they exist for the turn only
    const files = images.map((i) => ({ path: join(cwd, `photo-${randomBytes(6).toString("hex")}.${i.mediaType.slice("image/".length)}`), data: i.data }));
    // Codex efforts: low…max (no "ultra" from us)
    try {
      for (const f of files) writeFileSync(f.path, Buffer.from(f.data, "base64"), { mode: 0o600 });
      const args = codexArgs({ system: cliSystem(req.system, session !== undefined), model: this.o.model, effort: this.o.effort, sessionId, mcpUrl: session?.url, images: files.map((f) => f.path) });
      // Codex keeps a code runner (read-only) we can't switch off: on macOS it also runs in a
      // sandbox that hides the credentials and the controller's data from it.
      const guard = this.o.deps.dataDir && process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec") ? cliReadGuardProfile(this.o.deps.dataDir, cwd) : undefined;
      const run = await runJsonl({
        bin: guard ? "/usr/bin/sandbox-exec" : bin,
        args: guard ? ["-p", guard, bin, ...args] : args,
        cwd,
        env: cliEnv(env, session ? { [CODEX_TOKEN_ENV]: session.token } : {}),
        stdin: prompt || "(a photo, no message)",
        signal: req.signal,
        onEvent: (e) => stream.push(e),
      });
      if (run.aborted || req.signal?.aborted) throw new ProviderError("Cancelled", false);
      const out = stream.finish(run);
      if (out.error) throw new ProviderError(out.error, false);
      const reply: CliNative = { role: "assistant", cli: "codex", sessionId: out.sessionId ?? sessionId, text: out.text };
      return { assistant: [reply], text: out.text, toolCalls: [], stop: "end_turn", stopDetail: undefined };
    } catch (e) {
      if (e instanceof CliSpawnError) throw new ProviderError(e.code === "ENOENT" ? CODEX_NOT_FOUND : `Couldn't start Codex: ${e.message}`, false);
      throw e;
    } finally {
      session?.close();
      for (const f of files) rmSync(f.path, { force: true });
    }
  }
}
