import { afterEach, describe, expect, it } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { PlanInput } from "@spindlemate/protocol";
import { registerMcp } from "../src/mcp/server.js";
import { createMcpToken, verifyMcpToken } from "../src/mcp/tokens.js";
import { rig, until } from "./support/scripted.js";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});

async function setup() {
  const r = rig();
  const { token, record } = createMcpToken("test agent");
  const app: FastifyInstance = Fastify();
  registerMcp(app, { tools: r.toolDeps, plans: r.plans, tokens: () => [record], log: (s, t, p) => r.store.log(s, t, p) });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const addr = app.server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  const url = new URL(`http://127.0.0.1:${port}/mcp`);
  cleanups.push(async () => {
    await app.close();
    r.cleanup();
  });
  const connect = async (bearer: string | undefined) => {
    const client = new Client({ name: "test", version: "1" });
    const transport = new StreamableHTTPClientTransport(url, bearer ? { requestInit: { headers: { Authorization: `Bearer ${bearer}` } } } : {});
    await client.connect(transport);
    cleanups.push(() => client.close());
    return client;
  };
  return { ...r, token, url, connect };
}

const text = (res: unknown) => JSON.parse(((res as { content: { text: string }[] }).content[0]!).text) as Record<string, unknown>;

const upPlan: PlanInput = { title: "Retract", summary: "Raise Z", steps: [{ description: "Retract to clearance", gcode: ["G53 G0 Z-1"] }] };

describe("MCP server", () => {
  it("tokens are stored hashed and verified", () => {
    const { token, record } = createMcpToken("x");
    expect(record.hash).not.toContain(token);
    expect(verifyMcpToken(token, [record])?.id).toBe(record.id);
    expect(verifyMcpToken(`${token}x`, [record])).toBeUndefined();
  });

  it("rejects requests without a valid bearer token", async () => {
    const { connect, url } = await setup();
    await expect(connect(undefined)).rejects.toThrow();
    await expect(connect("wrong")).rejects.toThrow();
    const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(res.status).toBe(401);
  });

  it("lists read tools plus submit_plan/get_plan_status and no motion tool", async () => {
    const { connect, token } = await setup();
    const client = await connect(token);
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(["get_status", "get_diagnose", "get_offsets", "list_files", "get_file", "get_file_stats", "get_probe_results", "get_events", "get_plan", "list_plans", "submit_plan", "get_plan_status"]));
    expect(names.some((n) => /jog|move|command|run/.test(n))).toBe(false);
  });

  it("read tools return data", async () => {
    const { connect, token, library, store } = await setup();
    library.add("part.nc", new TextEncoder().encode("G0 X1\nG0 X2\nG0 X3\n"));
    store.log("copilot", "capture", { plan: "p", name: "top", value: -12, at: 1 });
    const client = await connect(token);
    expect(text(await client.callTool({ name: "get_status", arguments: {} }))).toMatchObject({ connection: "connected", state: "Idle", tool: { number: 1, lengthOffset: -12.5 } });
    const files = text(await client.callTool({ name: "list_files", arguments: {} }));
    expect((files["library"] as { name: string }[])[0]!.name).toBe("part.nc");
    expect(files["sd"]).toMatchObject({ dir: "/sd/gcodes" });
    const f = text(await client.callTool({ name: "get_file", arguments: { name: "part.nc", limit: 2 } }));
    expect(f).toMatchObject({ lines: ["G0 X1", "G0 X2"], truncated: true });
    expect(text(await client.callTool({ name: "get_probe_results", arguments: {} }))).toMatchObject({ results: [{ name: "top", value: -12 }] });
    expect(text(await client.callTool({ name: "get_offsets", arguments: {} }))).toHaveProperty("unavailable");
    const bad = await client.callTool({ name: "get_file", arguments: { name: "missing.nc" } });
    expect(bad.isError).toBe(true);
  });

  it("submit_plan creates a proposed mcp plan; blocked plans come back rejected with reasons", async () => {
    const { connect, token, plans } = await setup();
    const client = await connect(token);
    const ok = text(await client.callTool({ name: "submit_plan", arguments: upPlan as unknown as Record<string, unknown> }));
    expect(ok["status"]).toBe("proposed");
    expect(plans.get(ok["planId"] as string)).toMatchObject({ source: "mcp", status: "proposed" });
    const rejected = await client.callTool({ name: "submit_plan", arguments: { title: "x", summary: "", steps: [{ description: "cfg", gcode: ["config-set sd a 1"] }] } });
    expect(rejected.isError).toBe(true);
    expect(text(rejected)["rejectionReasons"]).toMatch(/denylisted/);
  });

  it("get_plan_status waits for a change", async () => {
    const { connect, token, plans } = await setup();
    const client = await connect(token);
    const { planId } = text(await client.callTool({ name: "submit_plan", arguments: upPlan as unknown as Record<string, unknown> })) as { planId: string };
    const now = text(await client.callTool({ name: "get_plan_status", arguments: { plan_id: planId } }));
    expect(now["status"]).toBe("proposed");
    const waiting = client.callTool({ name: "get_plan_status", arguments: { plan_id: planId, wait_seconds: 5 } });
    await new Promise((r) => setTimeout(r, 50));
    await plans.approve(planId);
    const changed = text(await waiting);
    expect(changed["status"]).not.toBe("proposed");
    await until(() => plans.get(planId)!.status === "done");
    const done = text(await client.callTool({ name: "get_plan_status", arguments: { plan_id: planId, wait_seconds: 1 } }));
    expect(done["status"]).toBe("done");
  });
});
