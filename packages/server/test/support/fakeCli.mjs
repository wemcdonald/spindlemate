// A stand-in for `claude -p` / `codex exec --json` in tests. It logs what it was given, then
// plays a script (FAKE_CLI_SCRIPT, a JSON file): events to print, MCP tool calls to make against
// the controller's endpoint, a hang (for abort tests), an exit code.
import { readFileSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";

const args = process.argv.slice(2);
const codex = args[0] === "exec";
const script = JSON.parse(readFileSync(process.env.FAKE_CLI_SCRIPT, "utf8"));
const stdin = readFileSync(0, "utf8");

function argAfter(flag) {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}
function mcpTarget() {
  if (codex) {
    const url = args.find((a) => a.startsWith("mcp_servers.makera.url="));
    return url ? { url: JSON.parse(url.slice("mcp_servers.makera.url=".length)), token: process.env.MAKERA_COPILOT_TOKEN } : undefined;
  }
  const file = argAfter("--mcp-config");
  if (!file) return undefined;
  const cfg = JSON.parse(readFileSync(file, "utf8")).mcpServers.makera;
  return { url: cfg.url, token: cfg.headers.Authorization.replace(/^Bearer /, "") };
}

async function rpc(target, method, params, id) {
  const r = await fetch(target.url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${target.token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  return { status: r.status, body: await r.json().catch(() => undefined) };
}

const log = { args, stdin, env: { token: process.env.MAKERA_COPILOT_TOKEN ? "set" : undefined, anthropicKey: process.env.ANTHROPIC_API_KEY, openaiKey: process.env.OPENAI_API_KEY }, pid: process.pid, calls: [], children: [] };
const save = () => process.env.FAKE_CLI_LOG && writeFileSync(process.env.FAKE_CLI_LOG, JSON.stringify(log));
save();
const print = (e) => process.stdout.write(`${JSON.stringify(e)}\n`);

for (const step of script) {
  if (step.emit) print(step.emit);
  if (step.stderr) process.stderr.write(step.stderr);
  if (step.call) {
    const target = mcpTarget();
    await rpc(target, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake", version: "0" } }, 1);
    const r = await rpc(target, "tools/call", { name: step.call.name, arguments: step.call.input ?? {} }, 2);
    log.calls.push({ name: step.call.name, status: r.status, result: r.body?.result, error: r.body?.error });
    save();
    if (codex) print({ type: "item.completed", item: { id: "item_x", type: "mcp_tool_call", server: "makera", tool: step.call.name, arguments: step.call.input ?? {}, result: r.body?.result ?? null, error: null, status: "completed" } });
    else print({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_x", content: r.body?.result?.content ?? [] }] } });
  }
  if (step.hang) {
    // a grandchild in the same process group: the abort must take it down too
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    log.children.push(child.pid);
    save();
    print({ type: "hanging" });
    await new Promise(() => {});
  }
  if (step.exit !== undefined) process.exit(step.exit);
}
