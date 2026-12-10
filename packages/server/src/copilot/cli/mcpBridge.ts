/**
 * The copilot's own tools for a CLI turn (Claude Code, Codex), over MCP. A loopback-only HTTP
 * listener (127.0.0.1, an ephemeral port) serves Streamable HTTP at /copilot-mcp/<conversation>.
 * Each turn opens a session: a random bearer token bound to that conversation, valid until the
 * turn ends. Calls go to the dispatcher the copilot gave the session, so the AI lock, plan
 * approval, safety checks and the chat's tool events work as they do for API-key providers.
 */
import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { ToolSpec } from "../tools.js";

/** What a tool call returns to the CLI. */
export interface BridgeResult {
  content: string;
  isError: boolean;
}

export type BridgeDispatch = (name: string, input: unknown) => Promise<BridgeResult>;

export interface BridgeSession {
  /** http://127.0.0.1:<port>/copilot-mcp/<conversation> */
  url: string;
  token: string;
  /** Ends the session: its token stops working. */
  close(): void;
}

interface Session {
  conversationId: string;
  tools: ToolSpec[];
  dispatch: BridgeDispatch;
}

/** The MCP server name the CLIs see; tool names become mcp__makera__<tool> (Claude Code). */
export const BRIDGE_SERVER_NAME = "makera";
const PATH = "/copilot-mcp/";
const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const MAX_BODY = 4 * 1024 * 1024;

const hash = (t: string) => createHash("sha256").update(t, "utf8").digest("hex");

export class CopilotMcpBridge {
  private sessions = new Map<string, Session>();
  private server: HttpServer | undefined;
  private port: Promise<number> | undefined;

  constructor(private readonly opts: { log?: (type: string, payload: unknown) => void } = {}) {}

  /** A session for one turn of one conversation. The listener starts on first use. */
  async open(conversationId: string, tools: ToolSpec[], dispatch: BridgeDispatch): Promise<BridgeSession> {
    const port = await this.listen();
    const token = `mccli_${randomBytes(32).toString("base64url")}`;
    const key = hash(token);
    this.sessions.set(key, { conversationId, tools, dispatch });
    return {
      url: `http://127.0.0.1:${port}${PATH}${encodeURIComponent(conversationId)}`,
      token,
      close: () => void this.sessions.delete(key),
    };
  }

  /** Sessions open now (tests). */
  get openSessions(): number {
    return this.sessions.size;
  }

  async close(): Promise<void> {
    this.sessions.clear();
    const s = this.server;
    this.server = undefined;
    this.port = undefined;
    if (s) await new Promise<void>((resolve) => s.close(() => resolve()));
  }

  private listen(): Promise<number> {
    this.port ??= new Promise<number>((resolve, reject) => {
      const server = createServer((req, res) => void this.handle(req, res));
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        server.unref(); // never what keeps the process alive
        this.server = server;
        resolve((server.address() as AddressInfo).port);
      });
    });
    return this.port;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const refuse = (code: number, message: string) => {
      if (res.headersSent) return;
      res.writeHead(code, { "content-type": "application/json", ...(code === 401 ? { "www-authenticate": 'Bearer realm="copilot"' } : {}) });
      res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32001, message }, id: null }));
    };
    try {
      // loopback only, and never a browser page (a page can reach 127.0.0.1 but always sends Origin)
      if (!LOOPBACK.has(req.socket.remoteAddress ?? "")) return refuse(403, "Forbidden");
      if (req.headers.origin !== undefined) return refuse(403, "Forbidden");
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (!url.pathname.startsWith(PATH)) return refuse(404, "Not found");
      const conversationId = decodeURIComponent(url.pathname.slice(PATH.length));
      const m = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? "");
      const session = m?.[1] ? this.sessions.get(hash(m[1])) : undefined;
      // a token works only for its own conversation, and only while its turn runs
      if (!session || session.conversationId !== conversationId) return refuse(401, "Unauthorized");
      if (req.method !== "POST") {
        res.writeHead(405, { allow: "POST", "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed" }, id: null }));
        return;
      }
      const body = await readJson(req);
      const server = this.mcpServer(session);
      const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true }) // stateless: no session ids;
      res.on("close", () => {
        void transport.close();
        void server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (e) {
      refuse(400, e instanceof Error ? e.message : String(e));
    }
  }

  private mcpServer(session: Session): Server {
    const server = new Server({ name: "makera-z1-copilot", version: "0.1.0" }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: session.tools.map((t) => ({ name: t.name, description: t.description, inputSchema: { ...t.inputSchema, type: "object" as const } })),
    }));
    server.setRequestHandler(CallToolRequestSchema, async (req): Promise<CallToolResult> => {
      const { name, arguments: args } = req.params;
      if (!session.tools.some((t) => t.name === name)) return { content: [{ type: "text", text: `Unknown tool ${name}` }], isError: true };
      // still open? (the turn may have ended while the request was in flight)
      if (![...this.sessions.values()].includes(session)) return { content: [{ type: "text", text: "This turn has ended." }], isError: true };
      this.opts.log?.("copilot.cli.tool", { conversationId: session.conversationId, name });
      const r = await session.dispatch(name, args ?? {});
      return { content: [{ type: "text", text: r.content }], ...(r.isError ? { isError: true } : {}) };
    });
    return server;
  }
}

function readJson(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error("Request too large"));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => {
      try {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve(text ? (JSON.parse(text) as unknown) : undefined);
      } catch {
        reject(new Error("Invalid JSON"));
      }
    });
    req.on("error", reject);
  });
}
