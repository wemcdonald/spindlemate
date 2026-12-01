/**
 * MCP server on the same Fastify app: Streamable HTTP at /mcp (stateless; a fresh server per
 * request), bearer-token auth. Read tools mirror the copilot's; motion only via submit_plan,
 * which lands in the same approval queue the web UI shows (labelled mcp).
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { Plan, PlanInput, PlanSource } from "@mc/protocol";
import type { SubmitOptions } from "../plans.js";
import { planInputSchema, planView, readTools, resultText, toPlanInput, type ToolDeps, type ToolOutcome } from "../copilot/tools.js";
import { verifyMcpToken, type McpTokenRecord } from "./tokens.js";

export interface McpPlans {
  submit(input: PlanInput, source: PlanSource, opts?: SubmitOptions): Promise<Plan>;
  get(id: string): Plan | undefined;
  waitForChange(id: string, timeoutMs: number): Promise<Plan>;
}

export interface McpDeps {
  tools: ToolDeps;
  plans: McpPlans;
  /** Current token records (settings `mcpTokens`). */
  tokens: () => readonly McpTokenRecord[];
  log?: (source: string, type: string, payload: unknown) => void;
  path?: string;
  /** AI lock (projects/aiLock.ts): undefined when this client may submit plans, else the refusal message. */
  aiLock?: (who: McpTokenRecord) => string | undefined;
  /** Extra tools (projects/tools.ts: parts, runs, travelers). */
  extraTools?: McpTool[];
}

export interface McpTool {
  name: string;
  description: string;
  schema: z.ZodObject;
  call(input: unknown, who: McpTokenRecord | undefined): Promise<ToolOutcome>;
}

const FINAL = new Set<Plan["status"]>(["rejected", "done", "failed", "aborted", "declined"]);

function asResult(out: ToolOutcome): CallToolResult {
  return out.ok ? { content: [{ type: "text", text: resultText(out.result, 100_000) }] } : { content: [{ type: "text", text: out.error }], isError: true };
}

function planStatus(p: Plan) {
  return { ...planView(p), rejectionReasons: p.status === "rejected" ? p.message : undefined };
}

export function buildMcpServer(deps: McpDeps, who?: McpTokenRecord): McpServer {
  const server = new McpServer({ name: "makera-z1-controller", version: "0.1.0" }, { capabilities: { tools: {} } });
  for (const t of readTools) {
    server.registerTool(t.name, { description: t.description, inputSchema: t.schema as z.ZodObject }, async (args: unknown) => asResult(await t.call(deps.tools, args)));
  }
  for (const t of deps.extraTools ?? []) {
    server.registerTool(t.name, { description: t.description, inputSchema: t.schema }, async (args: unknown) => asResult(await t.call(args, who)));
  }
  server.registerTool(
    "submit_plan",
    {
      description:
        "Submit a plan of machine steps (plain-English description + G-code per step). The server's safety classifier checks every step; blocked plans come back rejected with reasons. Valid plans wait for Will's approval in the web UI. Returns the plan id and status; use get_plan_status to follow it.",
      inputSchema: planInputSchema,
    },
    async (args: unknown): Promise<CallToolResult> => {
      const parsed = planInputSchema.safeParse(args);
      if (!parsed.success) return { content: [{ type: "text", text: `Invalid plan: ${z.prettifyError(parsed.error)}` }], isError: true };
      const refusal = who && deps.aiLock ? deps.aiLock(who) : undefined;
      if (refusal) return { content: [{ type: "text", text: refusal }], isError: true };
      const plan = await deps.plans.submit(toPlanInput(parsed.data), "mcp");
      const body = { planId: plan.id, status: plan.status, rejectionReasons: plan.status === "rejected" ? plan.message : undefined, steps: plan.steps.map((s) => ({ index: s.index, verdict: s.verdict.verdict, reasons: s.verdict.reasons })) };
      return { content: [{ type: "text", text: resultText(body) }], ...(plan.status === "rejected" ? { isError: true } : {}) };
    },
  );
  server.registerTool(
    "get_plan_status",
    {
      description: "Status, step progress, machine output and captured results of a plan. With wait_seconds (max 60), waits until the plan changes (step advance, pause, or finish) before answering.",
      inputSchema: z.object({ plan_id: z.string(), wait_seconds: z.number().min(0).max(60).default(0) }),
    },
    async (args: unknown): Promise<CallToolResult> => {
      const input = z.object({ plan_id: z.string(), wait_seconds: z.number().min(0).max(60).default(0) }).safeParse(args);
      if (!input.success) return { content: [{ type: "text", text: z.prettifyError(input.error) }], isError: true };
      let plan = deps.plans.get(input.data.plan_id);
      if (!plan) return { content: [{ type: "text", text: `No plan ${input.data.plan_id}` }], isError: true };
      if (input.data.wait_seconds > 0 && !FINAL.has(plan.status)) plan = await deps.plans.waitForChange(plan.id, input.data.wait_seconds * 1000);
      return { content: [{ type: "text", text: resultText(planStatus(plan), 100_000) }] };
    },
  );
  return server;
}

function bearer(req: FastifyRequest): string | undefined {
  const h = req.headers.authorization;
  if (!h) return undefined;
  const m = /^Bearer\s+(.+)$/i.exec(h);
  return m?.[1]?.trim();
}

/** Mount the MCP endpoint (POST/GET/DELETE on `path`, default /mcp). */
export function registerMcp(app: FastifyInstance, deps: McpDeps): void {
  const path = deps.path ?? "/mcp";
  const handler = async (req: FastifyRequest, reply: FastifyReply) => {
    const token = bearer(req);
    const who = token ? verifyMcpToken(token, deps.tokens()) : undefined;
    if (!who) {
      return reply
        .code(401)
        .header("www-authenticate", 'Bearer realm="mcp"')
        .send({ jsonrpc: "2.0", error: { code: -32001, message: "Unauthorized: send Authorization: Bearer <token>" }, id: null });
    }
    if (req.method !== "POST") {
      // Stateless server: no standalone SSE stream or session to delete.
      return reply.code(405).header("allow", "POST").send({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed" }, id: null });
    }
    deps.log?.("mcp", "mcp.request", { token: who.name, method: (req.body as { method?: unknown } | undefined)?.method });
    const server = buildMcpServer(deps, who);
    const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true }) // no sessionIdGenerator = stateless;
    reply.hijack();
    reply.raw.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req.raw, reply.raw, req.body);
  };
  app.route({ method: ["GET", "POST", "DELETE"], url: path, handler });
}
