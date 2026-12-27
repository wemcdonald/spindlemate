import { afterEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { ClaudeStream, claudeError, CLAUDE_NOT_SIGNED_IN } from "../src/copilot/cli/claudeCode.js";
import { CodexStream, codexError, CODEX_NOT_SIGNED_IN } from "../src/copilot/cli/codex.js";
import { CopilotMcpBridge } from "../src/copilot/cli/mcpBridge.js";
import { pendingTurn } from "../src/copilot/cli/base.js";

/** Recorded from real runs (claude 2.1.339 / codex-cli 0.158.0, one ping tool over the bridge). */
const events = (name: string) =>
  readFileSync(new URL(`./fixtures/cli/${name}`, import.meta.url), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>);

describe("Claude Code stream-json (recorded)", () => {
  it("text deltas, session id and a clean end, with the tool call's messages ignored", () => {
    const deltas: string[] = [];
    const s = new ClaudeStream((t) => deltas.push(t), "claude-haiku-4-5");
    for (const e of events("claude-tool-turn.jsonl")) s.push(e);
    const out = s.finish({ code: 0, stderr: "" });
    expect(out).toEqual({ sessionId: "9bc85892-8a36-46c6-81a4-2e1141ce9a03", text: "OK.", stop: "end_turn", error: undefined });
    expect(deltas).toEqual(["OK", "."]);
  });

  it("without partial messages, takes the text from the assistant events", () => {
    const deltas: string[] = [];
    const s = new ClaudeStream((t) => deltas.push(t), undefined);
    for (const e of events("claude-tool-turn.jsonl").filter((e) => e["type"] !== "stream_event")) s.push(e);
    expect(s.finish({ code: 0, stderr: "" }).text).toBe("OK.");
    expect(deltas).toEqual(["OK."]);
  });

  it("errors in plain words", () => {
    expect(claudeError("Invalid API key · Please run /login", {})).toBe(CLAUDE_NOT_SIGNED_IN);
    expect(claudeError("", { status: 401 })).toBe(CLAUDE_NOT_SIGNED_IN);
    expect(claudeError("Claude AI usage limit reached|1798761600", {})).toMatch(/^Your Claude plan's limit is reached until \d\d:\d\d\.$/);
    expect(claudeError("You've hit your limit · resets 3pm (America/Los_Angeles)", {})).toBe("Your Claude plan's limit is reached until 3pm.");
    expect(claudeError("", { status: 429 })).toBe("Your Claude plan's limit is reached; try again later.");
    expect(claudeError("model: claude-x not_found_error", { model: "claude-x" })).toMatch(/can't use the model claude-x/);
    expect(claudeError("No conversation found with session ID: abc", {})).toMatch(/lost this conversation's session/);
    expect(claudeError("", { mcpFailed: true, code: 1 })).toMatch(/couldn't reach the controller's copilot tools/);
    expect(claudeError("boom sk-ant-api03-secretsecret\nmore", { code: 1 })).toBe("Claude Code stopped: boom …");
  });

  it("a failed MCP connection at init is reported", () => {
    const s = new ClaudeStream(() => undefined, undefined);
    s.push({ type: "system", subtype: "init", session_id: "s", mcp_servers: [{ name: "makera", status: "failed" }] });
    s.push({ type: "result", subtype: "error_during_execution", is_error: true, session_id: "s" });
    expect(s.finish({ code: 1, stderr: "" }).error).toMatch(/couldn't reach the controller's copilot tools/);
  });
});

describe("Codex exec --json (recorded)", () => {
  it("whole messages as text, the thread id, a warning item that isn't fatal", () => {
    const deltas: string[] = [];
    const s = new CodexStream((t) => deltas.push(t), undefined);
    for (const e of events("codex-tool-turn.jsonl")) s.push(e);
    expect(s.finish({ code: 0, stderr: "" })).toEqual({ sessionId: "01a25d82-0fd4-71b1-88ee-d810e45cf1d3", text: "I’ll call the ping tool once.\n\nOK.", error: undefined });
    expect(deltas.join("")).toBe("I’ll call the ping tool once.\n\nOK.");
  });

  it("a turn that never completed is an error", () => {
    const s = new CodexStream(() => undefined, undefined);
    s.push({ type: "thread.started", thread_id: "t" });
    s.push({ type: "error", message: "stream disconnected before completion" });
    expect(s.finish({ code: 1, stderr: "" }).error).toBe("Codex stopped: stream disconnected before completion");
  });

  it("errors in plain words", () => {
    expect(codexError("You've hit your usage limit. Try again in 2 hours.", undefined, 1)).toBe("Your ChatGPT plan's limit is reached until 2 hours.");
    expect(codexError("429 Too Many Requests", undefined, 1)).toBe("Your ChatGPT plan's limit is reached; try again later.");
    expect(codexError("Not logged in", undefined, 1)).toBe(CODEX_NOT_SIGNED_IN);
    expect(codexError("The 'gpt-x' model is not supported when using Codex with a ChatGPT account.", "gpt-x", 1)).toMatch(/can't use the model gpt-x with a ChatGPT plan/);
    expect(codexError("", undefined, 2)).toBe("Codex stopped without an answer (exit 2).");
  });
});

describe("pendingTurn", () => {
  it("resumes the newest reply's session and sends every unanswered user message", () => {
    const h = [
      { role: "user", text: "a" },
      { role: "assistant", cli: "claude", sessionId: "s1", text: "A" },
      { role: "user", text: "b", context: "cb" },
      { role: "user", text: "c" },
    ];
    expect(pendingTurn(h, "claude")).toEqual({ sessionId: "s1", prompt: "cb\n\nb\n\nc", images: [] });
    expect(pendingTurn(h, "codex").sessionId).toBeUndefined();
  });
});

describe("the copilot's MCP endpoint", () => {
  const bridge = new CopilotMcpBridge();
  afterEach(() => undefined);
  const tools = [{ name: "get_status", description: "status", inputSchema: { type: "object" as const, properties: {} } }];
  const post = (url: string, token: string | undefined, body: unknown, headers: Record<string, string> = {}) =>
    fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
      body: JSON.stringify(body),
    });
  const list = { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} };

  it("serves exactly the turn's tools to its own token, and dispatches calls", async () => {
    const calls: unknown[] = [];
    const s = await bridge.open("conv-A", tools, async (name, input) => {
      calls.push({ name, input });
      return { content: "Idle", isError: false };
    });
    expect(s.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/copilot-mcp\/conv-A$/);
    const r = await post(s.url, s.token, list);
    expect(r.status).toBe(200);
    const body = (await r.json()) as { result: { tools: { name: string }[] } };
    expect(body.result.tools.map((t) => t.name)).toEqual(["get_status"]);
    const c = await post(s.url, s.token, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "get_status", arguments: { a: 1 } } });
    expect(((await c.json()) as { result: unknown }).result).toEqual({ content: [{ type: "text", text: "Idle" }] });
    expect(calls).toEqual([{ name: "get_status", input: { a: 1 } }]);
    s.close();
  });

  it("refuses a wrong token, another conversation's token, a closed turn's token, and browsers", async () => {
    const a = await bridge.open("conv-A", tools, async () => ({ content: "A", isError: false }));
    const b = await bridge.open("conv-B", tools, async () => ({ content: "B", isError: false }));
    expect((await post(a.url, undefined, list)).status).toBe(401);
    expect((await post(a.url, "mccli_wrong", list)).status).toBe(401);
    expect((await post(a.url, b.token, list)).status).toBe(401); // B's token on A's endpoint
    expect((await post(a.url, a.token, list, { origin: "http://evil.example" })).status).toBe(403);
    expect((await fetch(a.url, { headers: { authorization: `Bearer ${a.token}` } })).status).toBe(405);
    a.close();
    expect((await post(a.url, a.token, list)).status).toBe(401);
    expect((await post(b.url, b.token, list)).status).toBe(200);
    b.close();
    expect(bridge.openSessions).toBe(0);
    await bridge.close();
  });
});
