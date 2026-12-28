import { afterEach, describe, expect, it } from "vitest";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CopilotEvent } from "@spindlemate/protocol";
import { ClaudeCodeProvider, CLAUDE_NOT_SIGNED_IN } from "../src/copilot/cli/claudeCode.js";
import { CodexProvider, CODEX_NOT_SIGNED_IN } from "../src/copilot/cli/codex.js";
import { CopilotMcpBridge } from "../src/copilot/cli/mcpBridge.js";
import type { CliDeps } from "../src/copilot/cli/base.js";
import { Copilot } from "../src/copilot/copilot.js";
import type { NativeMessage, Provider, TurnRequest } from "../src/copilot/provider.js";
import { rig } from "./support/scripted.js";

const FAKE = new URL("./support/fakeCli.mjs", import.meta.url).pathname;
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

interface FakeLog {
  args: string[];
  stdin: string;
  env: { token: string | undefined; anthropicKey: string | undefined; openaiKey: string | undefined };
  pid: number;
  calls: { name: string; status: number; result?: { content: { text: string }[]; isError?: boolean } }[];
  children: number[];
}

/** A fake `claude`/`codex` playing `script`, and the deps a provider runs it with. */
function fake(script: unknown[]) {
  const dir = mkdtempSync(join(tmpdir(), "fake-cli-"));
  const bin = join(dir, "fakecli");
  writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${FAKE}" "$@"\n`);
  chmodSync(bin, 0o755);
  const scriptFile = join(dir, "script.json");
  const logFile = join(dir, "log.json");
  writeFileSync(scriptFile, JSON.stringify(script));
  const bridge = new CopilotMcpBridge();
  const deps: CliDeps = {
    bridge: () => bridge,
    workDir: join(dir, "work"),
    env: { PATH: process.env["PATH"] ?? "", CLAUDE_BIN: bin, CODEX_BIN: bin, FAKE_CLI_SCRIPT: scriptFile, FAKE_CLI_LOG: logFile, ANTHROPIC_API_KEY: "sk-ant-should-not-pass", OPENAI_API_KEY: "sk-should-not-pass" },
  };
  cleanups.push(async () => {
    await bridge.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    deps,
    bridge,
    dir,
    setScript: (s: unknown[]) => writeFileSync(scriptFile, JSON.stringify(s)),
    log: (): FakeLog => JSON.parse(readFileSync(logFile, "utf8")) as FakeLog,
  };
}

const claudeText = (session: string, text: string) => [
  { emit: { type: "system", subtype: "init", session_id: session, tools: ["mcp__makera__get_status"], mcp_servers: [{ name: "makera", status: "connected" }] } },
  { emit: { type: "stream_event", event: { type: "message_start", message: { id: "m1" } }, session_id: session } },
  { emit: { type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }, session_id: session } },
  ...text.split(/(?<= )/).map((t) => ({ emit: { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: t } }, session_id: session } })),
  { emit: { type: "assistant", message: { id: "m1", role: "assistant", content: [{ type: "text", text }] }, session_id: session } },
  { emit: { type: "stream_event", event: { type: "content_block_stop", index: 0 }, session_id: session } },
];
const claudeDone = (session: string, result: string) => ({ emit: { type: "result", subtype: "success", is_error: false, result, stop_reason: "end_turn", session_id: session } });

function req(p: Provider, history: NativeMessage[], extra: Partial<TurnRequest> = {}): TurnRequest {
  return { system: "SYSTEM", tools: [], history, signal: undefined, onText: () => undefined, ...extra };
}

describe("ClaudeCodeProvider (fake CLI)", () => {
  it("streams text, sends the prompt on stdin with the flags that matter, and keeps the session id", async () => {
    const f = fake([...claudeText("sess-1", "Hello there Will."), claudeDone("sess-1", "Hello there Will.")]);
    const p = new ClaudeCodeProvider({ model: "claude-opus-5-5", effort: "high", deps: f.deps });
    const deltas: string[] = [];
    const r = await p.turn(req(p, p.userMessage("Hi", "<machine_context>x</machine_context>"), { onText: (t) => deltas.push(t) }));
    expect(r.text).toBe("Hello there Will.");
    expect(deltas.join("")).toBe("Hello there Will.");
    expect(r.toolCalls).toEqual([]);
    expect(r.stop).toBe("end_turn");
    expect(r.assistant).toEqual([{ role: "assistant", cli: "claude", sessionId: "sess-1", text: "Hello there Will." }]);
    const log = f.log();
    expect(log.stdin).toBe("<machine_context>x</machine_context>\n\nHi");
    const a = log.args;
    expect(a.slice(0, 5)).toEqual(["-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages"]);
    expect(a[a.indexOf("--tools") + 1]).toBe("");
    expect(a[a.indexOf("--setting-sources") + 1]).toBe("");
    expect(a[a.indexOf("--permission-mode") + 1]).toBe("dontAsk");
    expect(a[a.indexOf("--system-prompt") + 1]).toBe("SYSTEM");
    expect(a[a.indexOf("--model") + 1]).toBe("claude-opus-5-5");
    expect(a[a.indexOf("--effort") + 1]).toBe("high");
    expect(a).toContain("--strict-mcp-config");
    expect(a).not.toContain("--bare");
    expect(a).not.toContain("--resume");
    expect(a).not.toContain("--mcp-config"); // no tools in this turn
    // the plan's login, not a key the server has
    expect(log.env.anthropicKey).toBeUndefined();
    expect(p.id).toBe("claude-code:claude-opus-5-5");
  });

  it("resumes the session next turn and sends only what came since the last reply", async () => {
    const f = fake([...claudeText("sess-1", "One."), claudeDone("sess-1", "One.")]);
    const p = new ClaudeCodeProvider({ model: undefined, deps: f.deps });
    const history: NativeMessage[] = [...p.userMessage("first", undefined)];
    const r1 = await p.turn(req(p, history));
    history.push(...r1.assistant, ...p.userMessage("second", "ctx2"));
    f.setScript([...claudeText("sess-1", "Two."), claudeDone("sess-1", "Two.")]);
    const r2 = await p.turn(req(p, history));
    expect(r2.text).toBe("Two.");
    const log = f.log();
    expect(log.args[log.args.indexOf("--resume") + 1]).toBe("sess-1");
    expect(log.stdin).toBe("ctx2\n\nsecond");
  });

  it("an MCP tool call goes through the endpoint to callTool, bound to the conversation; the token dies with the turn", async () => {
    const f = fake([
      { emit: { type: "system", subtype: "init", session_id: "s", mcp_servers: [{ name: "makera", status: "connected" }] } },
      { call: { name: "get_status", input: { verbose: true } } },
      ...claudeText("s", "Idle."),
      claudeDone("s", "Idle."),
    ]);
    const p = new ClaudeCodeProvider({ model: undefined, deps: f.deps });
    const calls: { name: string; input: unknown }[] = [];
    const r = await p.turn(
      req(p, p.userMessage("status?", undefined), {
        tools: [{ name: "get_status", description: "status", inputSchema: { type: "object", properties: { verbose: { type: "boolean" } } } }],
        conversationId: "conv-A",
        callTool: async (name, input) => {
          calls.push({ name, input });
          return { content: '{"state":"Idle"}', isError: false };
        },
      }),
    );
    expect(r.text).toBe("Idle.");
    expect(calls).toEqual([{ name: "get_status", input: { verbose: true } }]);
    const log = f.log();
    expect(log.calls[0]).toMatchObject({ name: "get_status", status: 200, result: { content: [{ type: "text", text: '{"state":"Idle"}' }] } });
    expect(log.args[log.args.indexOf("--allowedTools") + 1]).toBe("mcp__makera");
    const cfg = log.args[log.args.indexOf("--mcp-config") + 1]!;
    expect(existsSync(cfg)).toBe(false); // the token's file is gone after the turn
    expect(f.bridge.openSessions).toBe(0);
    expect(log.args.join(" ")).not.toMatch(/mccli_/); // never on the command line
  });

  it("abort kills the process group (the CLI and what it started)", async () => {
    const f = fake([{ emit: { type: "system", subtype: "init", session_id: "s" } }, { hang: true }]);
    const p = new ClaudeCodeProvider({ model: undefined, deps: f.deps });
    const ac = new AbortController();
    const turn = p.turn(req(p, p.userMessage("go", undefined), { signal: ac.signal }));
    const t0 = Date.now();
    let log: FakeLog | undefined;
    while (Date.now() - t0 < 5000) {
      try {
        log = f.log();
        if (log.children.length) break;
      } catch {
        /* not written yet */
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(log?.children.length).toBe(1);
    ac.abort();
    await expect(turn).rejects.toThrow("Cancelled");
    const alive = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    const t1 = Date.now();
    while ((alive(log!.pid) || alive(log!.children[0]!)) && Date.now() - t1 < 3000) await new Promise((r) => setTimeout(r, 25));
    expect(alive(log!.pid)).toBe(false);
    expect(alive(log!.children[0]!)).toBe(false);
  });

  it("maps a login failure and a reached limit to plain words", async () => {
    const f = fake([{ emit: { type: "result", subtype: "success", is_error: true, result: "Not logged in · Please run /login", session_id: "s" } }, { exit: 1 }]);
    const p = new ClaudeCodeProvider({ model: undefined, deps: f.deps });
    await expect(p.turn(req(p, p.userMessage("hi", undefined)))).rejects.toThrow(CLAUDE_NOT_SIGNED_IN);
    const resets = new Date(2026, 11, 9, 15, 0, 0).getTime() / 1000;
    f.setScript([
      { emit: { type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: resets, rateLimitType: "five_hour" }, session_id: "s" } },
      { emit: { type: "result", subtype: "success", is_error: true, result: "You've hit your limit · resets 3pm", session_id: "s" } },
      { exit: 1 },
    ]);
    await expect(p.turn(req(p, p.userMessage("hi", undefined)))).rejects.toThrow("Your Claude plan's limit is reached until 15:00.");
  });

  it("says plainly when the CLI isn't installed", async () => {
    const f = fake([]);
    const p = new ClaudeCodeProvider({ model: undefined, deps: { ...f.deps, env: { PATH: f.dir, CLAUDE_BIN: join(f.dir, "missing") } } });
    await expect(p.turn(req(p, p.userMessage("hi", undefined)))).rejects.toThrow(/Claude Code isn't installed/);
  });
});

describe("CodexProvider (fake CLI)", () => {
  const codexTurn = (thread: string, texts: string[]) => [
    { emit: { type: "thread.started", thread_id: thread } },
    { emit: { type: "item.completed", item: { id: "item_0", type: "error", message: "a config warning" } } },
    { emit: { type: "turn.started" } },
    ...texts.map((t, i) => ({ emit: { type: "item.completed", item: { id: `item_${i + 1}`, type: "agent_message", text: t } } })),
    { emit: { type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } } },
  ];

  it("runs exec --json with the shell off and our MCP server, then resumes the thread", async () => {
    const f = fake([...codexTurn("th-1", ["Checking.", "Idle."])]);
    const p = new CodexProvider({ model: "gpt-6.2-sol", effort: "max", deps: f.deps });
    const deltas: string[] = [];
    const calls: string[] = [];
    const tools = [{ name: "get_status", description: "status", inputSchema: { type: "object" as const, properties: {} } }];
    const callTool = async (name: string) => {
      calls.push(name);
      return { content: "ok", isError: false };
    };
    f.setScript([{ emit: { type: "thread.started", thread_id: "th-1" } }, { call: { name: "get_status" } }, ...codexTurn("th-1", ["Checking.", "Idle."]).slice(1)]);
    const history: NativeMessage[] = [...p.userMessage("status?", "ctx")];
    const r = await p.turn(req(p, history, { tools, conversationId: "c1", callTool, onText: (t) => deltas.push(t) }));
    expect(r.text).toBe("Checking.\n\nIdle.");
    expect(deltas.join("")).toBe("Checking.\n\nIdle.");
    expect(calls).toEqual(["get_status"]);
    let log = f.log();
    expect(log.calls[0]).toMatchObject({ status: 200 });
    expect(log.env.token).toBe("set");
    expect(log.env.openaiKey).toBeUndefined();
    const a = log.args;
    expect(a.slice(0, 2)).toEqual(["exec", "--json"]);
    for (const flag of ["--skip-git-repo-check", "--ignore-user-config", "--ignore-rules"]) expect(a).toContain(flag);
    expect(a).toContain('sandbox_mode="read-only"');
    expect(a).toContain('approval_policy="never"');
    expect(a).toContain('model_reasoning_effort="max"');
    expect(a.find((x) => x.startsWith("developer_instructions="))).toMatch(/^developer_instructions="SYSTEM\\n\\nYour tools come from the controller's MCP server/);
    expect(a[a.indexOf("--disable") + 1]).toBe("shell_tool");
    expect(a).toContain("unified_exec");
    expect(a[a.indexOf("-m") + 1]).toBe("gpt-6.2-sol");
    expect(a.at(-1)).toBe("-");
    expect(a).not.toContain("resume");
    expect(a.join(" ")).not.toMatch(/mccli_/);

    history.push(...r.assistant, ...p.userMessage("again", undefined));
    f.setScript(codexTurn("th-1", ["Still idle."]));
    await p.turn(req(p, history));
    log = f.log();
    expect(log.args.slice(-3)).toEqual(["resume", "th-1", "-"]);
    expect(log.stdin).toBe("again");
  });

  it("maps a failed turn: limit with its time, login", async () => {
    const f = fake([{ emit: { type: "thread.started", thread_id: "t" } }, { emit: { type: "turn.failed", error: { message: "You've hit your usage limit. Upgrade to Pro or try again at 3:05 PM." } } }, { exit: 1 }]);
    const p = new CodexProvider({ model: undefined, deps: f.deps });
    await expect(p.turn(req(p, p.userMessage("hi", undefined)))).rejects.toThrow("Your ChatGPT plan's limit is reached until 3:05 PM.");
    f.setScript([{ stderr: "Error: Not logged in. Run codex login.\n" }, { exit: 1 }]);
    await expect(p.turn(req(p, p.userMessage("hi", undefined)))).rejects.toThrow(CODEX_NOT_SIGNED_IN);
  });
});

describe("Copilot on a subscription CLI", () => {
  it("MCP tool calls show in the chat in order, and propose_plan ends the turn as plan_proposed", async () => {
    const r = rig();
    cleanups.push(r.cleanup);
    const f = fake([]);
    const provider = new ClaudeCodeProvider({ model: "claude-opus-5-5", deps: f.deps });
    const copilot = new Copilot({ store: r.store, plans: r.plans, tools: r.toolDeps, provider: () => provider, approvalMode: r.approvalMode, systemPrompt: "SYSTEM v1" });
    const events: CopilotEvent[] = [];
    copilot.on("copilot", (e) => events.push(e));
    const plan = { title: "Retract", summary: "Raise Z", steps: [{ description: "Retract to clearance", gcode: ["G53 G0 Z-1"] }] };
    f.setScript([
      { emit: { type: "system", subtype: "init", session_id: "s1", mcp_servers: [{ name: "makera", status: "connected" }] } },
      ...claudeText("s1", "Let me look."),
      { call: { name: "get_status" } },
      { emit: { type: "stream_event", event: { type: "message_start", message: { id: "m2" } }, session_id: "s1" } },
      { call: { name: "propose_plan", input: plan } },
      { call: { name: "propose_plan", input: plan } },
      ...claudeText("s1", "Plan is with you."),
      claudeDone("s1", "Plan is with you."),
    ]);
    const id = await copilot.send(undefined, "Raise Z please");
    await copilot.idle(id);
    const log = f.log();
    expect(log.calls.map((c) => c.name)).toEqual(["get_status", "propose_plan", "propose_plan"]);
    expect(log.calls[1]!.result?.isError).toBeUndefined();
    expect(log.calls[2]!.result).toMatchObject({ isError: true, content: [{ text: "Only one plan per turn. The first plan is already with Will." }] });
    // the AI's tools from the system list, nothing else
    const kinds = events.filter((e) => e.conversationId === id).map((e) => (e.kind === "message" ? `message:${e.message.role}` : e.kind));
    expect(kinds.filter((k) => k !== "delta" && k !== "plan")).toEqual([
      "started",
      "message:user",
      "message:assistant", // "Let me look." before its tool call
      "toolCall",
      "toolResult",
      "message:tool",
      "toolCall",
      "message:plan",
      "toolResult",
      "toolCall",
      "toolResult",
      "message:assistant",
      "done",
    ]);
    const done = events.find((e) => e.kind === "done");
    expect(done).toMatchObject({ stop: "plan_proposed" });
    const texts = copilot.summary(id)!.messages.filter((m) => m.role === "assistant").map((m) => m.text);
    expect(texts).toEqual(["Let me look.", "Plan is with you."]);
    expect(r.plans.list(5)[0]).toMatchObject({ title: "Retract", conversationId: id, source: "copilot" });
    // the next turn resumes the CLI session
    f.setScript([...claudeText("s1", "Ok."), claudeDone("s1", "Ok.")]);
    await copilot.send(id, "thanks");
    await copilot.idle(id);
    expect(f.log().args).toContain("s1");
    expect(readdirSync(join(f.dir, "work", "claude"))).toEqual([]); // nothing left in the scratch dir
  });
});
