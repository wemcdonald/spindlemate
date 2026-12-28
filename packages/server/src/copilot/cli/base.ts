/**
 * What the two subscription providers share: their native history, the prompt for a turn, the
 * MCP session for the copilot's tools, and a scratch working directory.
 */
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AiEffort } from "@spindlemate/protocol";
import type { ImageInput } from "../images.js";
import type { NativeMessage, ToolResult, TurnRequest } from "../provider.js";
import { BRIDGE_SERVER_NAME, CopilotMcpBridge, type BridgeSession } from "./mcpBridge.js";
import type { CliName } from "./process.js";

/** History entries of a CLI conversation. The CLI keeps the real transcript; we keep its session id. */
export type CliNative = { role: "user"; text: string; context?: string | undefined; images?: ImageInput[] | undefined } | { role: "assistant"; cli: CliName; sessionId: string | undefined; text: string };

export interface CliDeps {
  /** the copilot's tools over MCP (one per server) */
  bridge: () => CopilotMcpBridge;
  /** scratch directory the CLIs run in (a subdirectory per CLI is made on use) */
  workDir: string;
  /** server environment (PATH, CLAUDE_BIN / CODEX_BIN); default process.env */
  env?: NodeJS.ProcessEnv;
  /** the controller's data folder: hidden from a CLI that keeps a code runner (Codex) */
  dataDir?: string;
}

let shared: CliDeps | undefined;
/** One bridge and a temp working directory, for callers that don't pass their own. */
export function defaultCliDeps(): CliDeps {
  if (!shared) {
    let bridge: CopilotMcpBridge | undefined;
    shared = { bridge: () => (bridge ??= new CopilotMcpBridge()), workDir: join(tmpdir(), "makera-copilot-cli") };
  }
  return shared;
}

export interface CliProviderOptions {
  model: string | undefined;
  effort?: AiEffort | undefined;
  deps: CliDeps;
}

const isCli = (m: NativeMessage): m is CliNative => typeof m === "object" && m !== null && "role" in m && ((m as CliNative).role === "user" || (m as CliNative).role === "assistant");

/**
 * The CLI session to resume (the newest reply's) and what to send: every user message since that
 * reply, so one that never got an answer (an error, a cancel) isn't lost.
 */
export function pendingTurn(history: readonly NativeMessage[], cli: CliName): { sessionId: string | undefined; prompt: string; images: ImageInput[] } {
  let i = history.length - 1;
  const pending: string[] = [];
  const images: ImageInput[] = [];
  for (; i >= 0; i--) {
    const m = history[i];
    if (!m || !isCli(m)) continue;
    if (m.role === "assistant") break;
    pending.unshift([m.context, m.text].filter(Boolean).join("\n\n"));
    images.unshift(...(m.images ?? []));
  }
  let sessionId: string | undefined;
  for (let j = i; j >= 0; j--) {
    const m = history[j];
    if (m && isCli(m) && m.role === "assistant" && m.cli === cli && m.sessionId) {
      sessionId = m.sessionId;
      break;
    }
  }
  return { sessionId, prompt: pending.filter(Boolean).join("\n\n"), images };
}

export function workDirFor(deps: CliDeps, cli: CliName): string {
  const dir = join(deps.workDir, cli);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/** The turn's MCP session, when it has tools and a way to run them. */
export async function openTools(deps: CliDeps, req: TurnRequest): Promise<BridgeSession | undefined> {
  const call = req.callTool;
  if (req.tools.length === 0 || !call) return undefined;
  return deps.bridge().open(req.conversationId ?? "turn", req.tools, async (name, input) => {
    const r: Pick<ToolResult, "content" | "isError"> = await call(name, input);
    return { content: r.content, isError: r.isError };
  });
}

/** The system prompt for a CLI: the copilot's, plus how its tools are named there. */
export function cliSystem(system: string, hasTools: boolean): string {
  return hasTools ? `${system}\n\nYour tools come from the controller's MCP server "${BRIDGE_SERVER_NAME}", so their names carry its prefix (propose_plan is mcp__${BRIDGE_SERVER_NAME}__propose_plan). You have no other tools: no shell, no file access.` : system;
}

export function userMessage(text: string, context: string | undefined, images: readonly ImageInput[] = []): NativeMessage[] {
  return [{ role: "user", text, ...(context ? { context } : {}), ...(images.length ? { images: [...images] } : {}) } satisfies CliNative];
}
