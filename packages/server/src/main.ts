import { fileURLToPath } from "node:url";
import { buildApp } from "./app.js";
import { DEFAULT_DRIVER_OPTIONS, MachineDriver } from "./driver.js";
import { Store } from "./store.js";
import { Library } from "./library.js";
import { JobService } from "./jobs.js";
import { analyzeGcode } from "./analyze.js";
import { transportFor, type TransportKind } from "./transport.js";
import { DEFAULT_SAFETY_CONFIG, escapePath, parseFileList, type ApprovalMode } from "@mc/protocol";
import { PlanService } from "./plans.js";
import { classifierStub } from "./classifierStub.js";
import { parseProbe } from "./probe.js";
import { Copilot } from "./copilot/copilot.js";
import { aiSettingsFromEnv, providerFromSettings } from "./copilot/factory.js";
import { registerCopilot } from "./copilot/register.js";
import type { ToolDeps } from "./copilot/tools.js";
import { registerMcp } from "./mcp/server.js";
import { hashToken, type McpTokenRecord } from "./mcp/tokens.js";

const env = process.env;
const readOnly = env["READ_ONLY"] !== "0";
const transport = (env["MACHINE_TRANSPORT"] ?? "tcp") as TransportKind;
const host = env["MACHINE_HOST"] || undefined;
const bind = env["BIND"] ?? "127.0.0.1";
const port = Number(env["PORT"] ?? 8080);
const discoveryPort = env["DISCOVERY_PORT"] === "off" ? undefined : Number(env["DISCOVERY_PORT"] ?? 3333);

const driver = new MachineDriver({
  ...DEFAULT_DRIVER_OPTIONS,
  host,
  port: Number(env["MACHINE_PORT"] ?? 2222),
  transport: transportFor(transport),
  readOnly,
  discoveryPort,
});
const store = new Store(env["DB_PATH"] ?? fileURLToPath(new URL("../../../data/events.db", import.meta.url)));
const library = new Library(store.db, env["FILES_DIR"] ?? fileURLToPath(new URL("../../../data/files", import.meta.url)), analyzeGcode);
const jobs = new JobService(driver, library);

// --- plans, copilot, MCP (classifier is a placeholder until @mc/safety lands) ---
const approvalMode = (env["APPROVAL_MODE"] ?? "plan_with_checkpoints") as ApprovalMode;
const plans = new PlanService({
  driver,
  store,
  classifier: classifierStub,
  safety: () => DEFAULT_SAFETY_CONFIG,
  approvalMode: () => approvalMode,
  snapshot: async () => {
    const st = driver.lastStatus;
    return { mpos: st ? { x: st.mpos.x, y: st.mpos.y, z: st.mpos.z } : undefined, homed: st !== undefined && st.state !== "Alarm", activeWcs: "G54", wcsOffsets: {}, toolOffsetZ: st?.tool?.tlo ?? 0, state: st?.state ?? "Unknown" };
  },
  parseProbe,
});
// driver.readOffsets() is being added by another agent; use it when present.
const readOffsets = (driver as unknown as { readOffsets?: () => Promise<object | undefined> }).readOffsets?.bind(driver);
const toolDeps: ToolDeps = {
  machine: driver,
  store,
  library,
  plans,
  listSdFiles: async (dir) => parseFileList((await driver.command(`ls -s ${escapePath(dir)}`, "server")).join("\n")),
  ...(readOffsets ? { readOffsets } : {}),
  job: () => jobs.state,
};
const copilot = new Copilot({ store, plans, tools: toolDeps, provider: providerFromSettings(() => aiSettingsFromEnv()), approvalMode: () => approvalMode });
// MCP tokens: settings `mcpTokens` will replace this; for now MCP_TOKENS holds comma-separated plaintext tokens.
const mcpTokens: McpTokenRecord[] = (env["MCP_TOKENS"] ?? "")
  .split(",")
  .map((t) => t.trim())
  .filter(Boolean)
  .map((t, i) => ({ id: `env-${i}`, name: `env-${i}`, hash: hashToken(t), createdAt: 0 }));

const app = await buildApp({
  driver,
  store,
  library,
  jobs,
  webDist: fileURLToPath(new URL("../../web/dist", import.meta.url)),
  jogHeartbeatTimeoutMs: 600,
  logger: true,
  plugins: [
    async (a, { broadcast }) => {
      registerMcp(a, { tools: toolDeps, plans, tokens: () => mcpTokens, log: (src, type, p) => store.log(src, type, p) });
      return registerCopilot(a, { broadcast, copilot, plans, log: (src, type, p) => store.log(src, type, p) });
    },
  ],
});

driver.on("log", (m) => app.log.info({ driver: true }, m));
driver.on("connection", (c) => app.log.info({ connection: c, identity: driver.identity }, "machine connection"));
driver.start();
await app.listen({ host: bind, port });
app.log.info({ readOnly, transport, host: host ?? "(discovery)", bind, port }, "z1 controller up");

const shutdown = async () => {
  await driver.stop();
  await app.close();
  store.close();
  process.exit(0);
};
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
