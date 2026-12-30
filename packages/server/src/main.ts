import { fileURLToPath } from "node:url";
import { buildApp } from "./app.js";
import { DEFAULT_DRIVER_OPTIONS, MachineDriver } from "./driver.js";
import { Store } from "./store.js";
import { Library } from "./library.js";
import { JobService } from "./jobs.js";
import { analyzeGcode, ESTIMATE_VERSION, estimateJob } from "./analyze.js";
import { transportFor, type TransportKind } from "makera-z1/node";
import { keySource, providerEntry, Settings } from "./settings.js";
import { MachineConfigService } from "./machineConfig.js";
import { CuttingTools, DEFAULT_MAKERA_LIBRARY, MakeraCatalog } from "./cuttingTools.js";
import { copilotCuttingTools, mcpCuttingTools, registerCuttingTools } from "./cuttingToolsPlugin.js";
import { LevelingService } from "./leveling.js";
import { copilotLevelingTools, mcpLevelingTools, registerLeveling } from "./levelingPlugin.js";
import { entryWarnings, fileWorkOrigins, JobFiles } from "./jobFiles.js";
import { dirname } from "node:path";
import { CodeAsks, copilotCodeTools, registerCodeAsks } from "./projects/codeTools.js";
import { copilotJobFileTools, mcpJobFileTools, registerJobFiles } from "./jobFilesPlugin.js";
import { Auth } from "./auth.js";
import { CameraBroker, DEFAULT_BROKER_OPTIONS, socketFactoryFor, Z1CameraSource } from "./camera.js";
import { accessoryState, AI_PROVIDERS, escapePath, parseFileList, parseProbeLine } from "@spindlemate/protocol";
import { PlanService } from "./plans.js";
import { waitForQuiet } from "./shutdown.js";
import { safetyClassifier } from "./classifier.js";
import { liveSnapshot, mountedSetup } from "./snapshot.js";
import { Copilot } from "./copilot/copilot.js";
import { effectiveAiSettings, effectiveFor, providerFromSettings } from "./copilot/factory.js";
import { fetchModels, plainAiError } from "./copilot/admin.js";
import { ModelCache, tierOf } from "./copilot/models.js";
import { registerCopilot } from "./copilot/register.js";
import type { ToolDeps } from "./copilot/tools.js";
import { registerMcp } from "./mcp/server.js";
import { CopilotMcpBridge } from "./copilot/cli/mcpBridge.js";
import { SubscriptionStatus } from "./copilot/cli/status.js";
import type { CliDeps } from "./copilot/cli/base.js";
import { createMcpToken } from "./mcp/tokens.js";
import { MachineStateService } from "./machineState.js";
import { registerMachineState } from "./machineStatePlugin.js";
import { createProjects } from "./projects/index.js";
import { registerProjects } from "./projects/register.js";
import { copilotDraftTools, withDraftContext } from "./onboarding/copilot.js";
import { createOnboarding } from "./onboarding/plugin.js";
import { copilotAgentHooks, copilotProjectTools, mcpHolder, mcpProjectTools, ProjectViews } from "./projects/tools.js";
import { apnsFromEnv } from "./push/apns.js";
import { registerPush } from "./push/plugin.js";
import { PushService } from "./push/service.js";
import type { JobState, Setup, WcsSlot } from "@spindlemate/protocol";

const env = process.env;
const readOnly = env["READ_ONLY"] !== "0";
const transport = (env["MACHINE_TRANSPORT"] ?? "tcp") as TransportKind;
const host = env["MACHINE_HOST"] || undefined;
const bind = env["BIND"] ?? "127.0.0.1";
const port = Number(env["PORT"] ?? 8080);
const discoveryPort = env["DISCOVERY_PORT"] === "off" ? undefined : Number(env["DISCOVERY_PORT"] ?? 3333);

const store = new Store(env["DB_PATH"] ?? fileURLToPath(new URL("../../../data/events.db", import.meta.url)));
const settings = new Settings(store.db);
const driver = new MachineDriver({
  ...DEFAULT_DRIVER_OPTIONS,
  host,
  port: Number(env["MACHINE_PORT"] ?? 2222),
  transport: transportFor(transport),
  readOnly,
  discoveryPort,
  homedMemory: { load: () => settings.get("homed"), save: (r) => settings.set("homed", r) },
});
const library = new Library(store.db, env["FILES_DIR"] ?? fileURLToPath(new URL("../../../data/files", import.meta.url)), analyzeGcode, ESTIMATE_VERSION);
const jobs = new JobService(driver, library, undefined, { load: () => store.getState<JobState>("job"), save: (s) => store.setState("job", s) }, estimateJob);
const auth = new Auth(store.db, settings);
const leveling = new LevelingService({
  driver,
  store,
  library,
  jobActive: () => jobs.active,
});
leveling.start();
const cuttingTools = new CuttingTools(store.db, new MakeraCatalog(env["MAKERA_LIBRARY_DB"] ?? DEFAULT_MAKERA_LIBRARY), (src, type, p) => store.log(src, type, p));
const camera = new CameraBroker(
  new Z1CameraSource({ host: () => driver.host, socketFactory: socketFactoryFor(transport) }),
  DEFAULT_BROKER_OPTIONS,
);

// --- plans (deterministic safety classifier), copilot, MCP ---
const plans: PlanService = new PlanService({
  driver,
  store,
  classifier: safetyClassifier,
  safety: () => settings.get("safety"),
  approvalMode: () => settings.get("approvalMode"),
  snapshot: () =>
    liveSnapshot(driver, machineState, {
      surfaces: () => machineState.surfaces,
      setup: () => currentSetup(),
      wcsZRebased: (wcs) => machineState.wcsZRebased(wcs),
      wcsZShift: (wcs) => machineState.wcsZShift(wcs),
      fileEntries: () => entryWarnings(library.list()),
      fileWcs: () => fileWorkOrigins(library.list()),
    }),
  parseProbe: parseProbeLine,
  readOnly: () => readOnly,
  readWcs: async (wcs) => {
    const o = await driver.readOffsets("server");
    const v = o.wcs[wcs as keyof typeof o.wcs];
    return v ? { x: v.x, y: v.y, z: v.z } : undefined;
  },
});
// --- machine state: tool/probe registration, offset change journal, explain, undo ---
const machineState: MachineStateService = new MachineStateService({ driver, store, plans });

const toolDeps: ToolDeps = {
  machine: driver,
  store,
  library,
  plans,
  listSdFiles: async (dir) => parseFileList((await driver.command(`ls -s ${escapePath(dir)}`, "server")).join("\n")),
  readOffsets: () => driver.readOffsets("server"),
  job: () => jobs.state,
  machineState,
  readCommand: (line) => driver.command(line, "server"),
};
// --- files and runs for agents: save, SD upload, load in the job strip, prepare a play step ---
const jobFiles = new JobFiles({
  driver,
  library,
  busy: () => (jobs.active ? `A job is ${jobs.state.phase}` : plans.active?.status === "running" ? `Plan "${plans.active.title}" is running` : undefined),
  listSd: async (dir) => parseFileList((await driver.command(`ls -s ${escapePath(dir)}`, "server")).join("\n")),
  inventory: () => cuttingTools.list(),
  leveling: () => leveling.state,
});
// --- parts / processes / runs (projects/) ---
const readWcs = async (wcs: WcsSlot) => {
  const o = await driver.readOffsets("server");
  const v = o.wcs[wcs];
  return v ? { x: v.x, y: v.y, z: v.z } : undefined;
};
/** Ask for a diagnose report (suction, probe laser) and wait for it, a second at most. */
async function freshDiagnose(d: typeof driver): Promise<void> {
  if (d.connection !== "connected") return;
  await new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(t);
      d.off("diagnose", done);
      resolve();
    };
    const t = setTimeout(done, 1000);
    d.on("diagnose", done);
    d.command("diagnose", "server").catch(done);
  });
}
let copilotRef: Copilot | undefined;
const partsDir = env["PARTS_DIR"] ?? fileURLToPath(new URL("../../../data/parts", import.meta.url));
const projects = createProjects({
  store,
  partsDir,
  plans,
  jobs,
  library,
  machine: driver,
  machineState: () => ({ tool: machineState.tool, probe: machineState.probe }),
  readWcs,
  wcsZShift: (wcs) => machineState.wcsZShift(wcs),
  readOffsets: () => driver.readOffsets("server"),
  onStatus: (fn) => {
    driver.on("status", fn);
    driver.on("diagnose", fn);
  },
  accessories: {
    state: () => accessoryState(driver.lastStatus, driver.lastDiagnose),
    ask: () => freshDiagnose(driver),
  },
  aiMarksSteps: () => settings.get("features").aiMarksSteps,
  ...(env["AI_LOCK_IDLE_MS"] ? { aiLockIdleMs: Number(env["AI_LOCK_IDLE_MS"]) } : {}),
  copilot: {
    cancel: (id) => copilotRef?.cancel(id),
    busyConversations: () => (copilotRef ? copilotRef.conversations.list(50).map((c) => c.id).filter((id) => copilotRef!.isBusy(id)) : []),
  },
});
const projectViews = new ProjectViews(projects, readWcs);

/** The setup on the machine per the active runs (for the A-axis check); see mountedSetup. */
function currentSetup(): Setup | undefined {
  return mountedSetup(projects.runs.open(), (run) => {
    try {
      return projects.runs.processOf(run);
    } catch {
      return undefined;
    }
  });
}

// Each provider's models, cached in the db; tier refs ("tier:opus") resolve through it.
const aiModels = new ModelCache({ store, fetch: (s) => fetchModels(s), plainError: plainAiError });
settings.resolveModel = (p, m) => aiModels.resolve(p, m);
// AI settings: the settings store wins; env (AI_*) fills fields left unset (e.g. effort, fallbacks).
const aiSettings = () => effectiveAiSettings(settings.get("ai"), env, settings.resolveModel);
/** The provider can be asked: it has a key (stored or in the environment) or a server address. */
const aiUsable = (p: (typeof AI_PROVIDERS)[number]) => {
  const ai = settings.get("ai");
  return keySource(p, ai.providers[p], env).keySource !== "none" || ai.providers[p]?.baseUrl !== undefined;
};
// Subscriptions (Claude Code, Codex): the copilot's tools reach the CLI over a loopback MCP
// listener; the CLIs run in an empty scratch directory.
const cliBridge = new CopilotMcpBridge({ log: (type, payload) => store.log("copilot", type, payload) });
const cliDeps: CliDeps = { bridge: () => cliBridge, workDir: env["COPILOT_CLI_DIR"] ?? fileURLToPath(new URL("../../../data/copilot-cli", import.meta.url)), env, dataDir: dirname(partsDir) };
const subscriptions = new SubscriptionStatus({ env });
const onSubscription = () => effectiveAiSettings(settings.get("ai"), env, settings.resolveModel).access === "subscription";
// Drafts and suggestions; the copilot pass on repo drafts runs only when an AI key (or a subscription) is set up.
const refineProvider = providerFromSettings(aiSettings, cliDeps);
const onboarding = createOnboarding({ store, settings, library, jobs, projects, provider: () => (onSubscription() || aiUsable(settings.get("ai").provider) ? refineProvider() : undefined) });
// part_run commands waiting for Will's OK in the Now bar (Settings → Safety → Copilot)
const codeAsks = new CodeAsks();
const copilot = new Copilot({
  store,
  plans,
  tools: toolDeps,
  provider: providerFromSettings(aiSettings, cliDeps),
  approvalMode: () => settings.get("approvalMode"),
  // the open draft sheet (if any) rides along in each turn's context; its tools edit the draft
  agent: withDraftContext(copilotAgentHooks(projects, projectViews), onboarding),
  extraTools: [...copilotProjectTools(projects, projectViews), ...copilotDraftTools(onboarding), ...copilotCuttingTools(cuttingTools), ...copilotLevelingTools(leveling), ...copilotJobFileTools(jobFiles),
    ...copilotCodeTools({
      projects,
      enabled: () => settings.get("features").aiCodes,
      push: () => settings.get("features").codePush,
      network: () => settings.get("features").codeNetwork,
      ask: () => settings.get("features").codeAsk,
      asks: codeAsks,
      dataDir: dirname(partsDir),
      jobFiles,
      log: (src, type, payload) => store.log(src, type, payload),
    }),
  ],
  cuttingTools: () => cuttingTools.summary(),
  jobs,
  machineState: () => {
    const st = driver.lastStatus;
    if (!st) return undefined;
    return `${st.state}${st.state === "Alarm" && st.haltReason !== undefined ? ` (alarm ${st.haltReason})` : ""}, ${driver.homed === true ? "homed" : "homing unknown"}`;
  },
});
copilotRef = copilot;
let someoneHere = (): boolean => false;
const push = new PushService({
  db: store.db,
  sender: apnsFromEnv(env, (m) => console.warn(m)),
  present: () => someoneHere(),
  log: (type, p) => store.log("server", type, p),
  memory: { load: () => store.getState("push"), save: (v) => store.setState("push", v) },
});
const app = await buildApp({
  driver,
  store,
  library,
  jobs,
  settings,
  auth,
  camera,
  // WEB_DIST: tests serve their own build, so a test run never changes what the live server serves
  webDist: env["WEB_DIST"] ?? fileURLToPath(new URL("../../web/dist", import.meta.url)),
  jogHeartbeatTimeoutMs: 600,
  logger: true,
  manualLock: () => (plans.active?.status === "running" ? `Plan "${plans.active.title}" is running` : undefined),
  machineConfig: new MachineConfigService({
    driver,
    store,
    backupDir: env["CONFIG_BACKUP_DIR"] ?? fileURLToPath(new URL("../../../data/config-backups", import.meta.url)),
    manualLock: () => (plans.active?.status === "running" ? `Plan "${plans.active.title}" is running` : undefined),
  }),
  aiModels,
  subscriptions,
  plugins: [
    // a followed tier moved to a newer model: say so once
    async (_a, { broadcast }) => {
      aiModels.onTierChange = (c) => {
        const title = `Copilot now uses ${c.name} (newest ${c.label})`;
        store.log("server", "ai.tier_changed", { provider: c.provider, tier: c.tier, from: c.from, to: c.to });
        store.log("server", "notify", { level: "info", title, body: undefined });
        broadcast({ type: "notify", level: "info", title, body: undefined });
        broadcast({ type: "settings", settings: settings.publicView() });
      };
      return undefined;
    },
    // before the copilot's and the projects' handlers: it also sees copilotCancel and runSetAside
    async (_a, { broadcast }) => {
      const ext = registerCodeAsks(codeAsks, broadcast, (src, type, p) => store.log(src, type, p));
      return {
        ...ext,
        async handle(m, reply) {
          // Set aside (Will, from the Now bar) also stops the copilot's reply, so it doesn't propose
          // a plan or a request for what he just set aside. The copilot's own run_set_aside doesn't.
          if (m.type === "runSetAside") {
            const stopped = copilot.cancelAll();
            if (stopped.length) store.log("ui", "copilot.stopped_by_set_aside", { conversations: stopped });
          }
          return ext.handle(m, reply);
        },
      };
    },
    async (a, { broadcast }) => registerMachineState(a, { broadcast, state: machineState, plans, log: (src, type, p) => store.log(src, type, p) }),
    async (a, { broadcast }) => {
      registerMcp(a, {
        tools: toolDeps,
        plans,
        tokens: () => settings.get("mcpTokens"),
        log: (src, type, p) => store.log(src, type, p),
        aiLock: (who) => projects.lock.require(mcpHolder(who)),
        extraTools: [...mcpProjectTools(projects, projectViews), ...mcpCuttingTools(cuttingTools), ...mcpLevelingTools(leveling), ...mcpJobFileTools(jobFiles)],
      });
      // MCP token management (session-authenticated like the rest of /api). Plaintext is shown once.
      a.post<{ Body: { name?: unknown } }>("/api/mcp-tokens", async (req, reply) => {
        const name = typeof req.body?.name === "string" && req.body.name.trim() ? req.body.name.trim().slice(0, 60) : "agent";
        const { token, record } = createMcpToken(name);
        settings.set("mcpTokens", [...settings.get("mcpTokens"), record]);
        store.log("ui", "mcp.token.created", { id: record.id, name });
        broadcast({ type: "settings", settings: settings.publicView() });
        return reply.send({ id: record.id, name, token });
      });
      a.delete<{ Params: { id: string } }>("/api/mcp-tokens/:id", async (req, reply) => {
        settings.set("mcpTokens", settings.get("mcpTokens").filter((t) => t.id !== req.params.id));
        store.log("ui", "mcp.token.deleted", { id: req.params.id });
        broadcast({ type: "settings", settings: settings.publicView() });
        return reply.send({ ok: true });
      });
      return registerCopilot(a, { broadcast, copilot, plans, log: (src, type, p) => store.log(src, type, p) });
    },
    async (a, { broadcast }) =>
      registerProjects(a, projects, { broadcast, log: (src, type, p) => store.log(src, type, p), conversation: (id) => copilot.summary(id), library: () => library.list() }),
    onboarding.plugin,
    async (a, { broadcast }) => registerCuttingTools(a, cuttingTools, broadcast),
    async (a, { broadcast }) => registerLeveling(a, leveling, broadcast),
    async (_a, { broadcast }) => registerJobFiles(jobFiles, library, broadcast),
    async (a, ctx) => {
      someoneHere = ctx.present;
      return registerPush(a, push, auth, ctx, (type, p) => store.log("ui", type, p));
    },
  ],
});

driver.on("log", (m) => app.log.info({ driver: true }, m));
driver.on("connection", (c) => app.log.info({ connection: c, identity: driver.identity }, "machine connection"));
driver.start();
machineState.start();
// model lists: now and daily, for the providers that are set up; the active provider's tier is followed
aiModels.start(
  () => AI_PROVIDERS.filter(aiUsable).map((p) => effectiveFor(settings.get("ai"), p, env, settings.resolveModel)),
  () => {
    const ai = settings.get("ai");
    const tier = tierOf(providerEntry(ai, ai.provider).model);
    return tier ? [{ provider: ai.provider, tier }] : [];
  },
);
// what already waits (plans and run steps kept over a restart), then once a second
push.observe({ type: "job", job: jobs.state });
push.observe({ type: "plans", plans: plans.list(20) });
push.observe({ type: "humanRequests", requests: projects.runs.requests() });
push.start();
await app.listen({ host: bind, port });
if (!auth.passwordSet) app.log.warn("No password set: auth is disabled. Run `pnpm --filter server passwd` to set one.");
if (!push.configured) app.log.info("No APNS_KEY_FILE: phones get no notifications.");
app.log.info({ readOnly, transport, host: host ?? "(discovery)", bind, port }, "spindlemate up");

// A stop signal waits (up to SHUTDOWN_WAIT_S, default 600) for a running plan step, an upload or a
// copilot turn; a second signal stops at once. See shutdown.ts.
const shutdownWaitMs = Number(env["SHUTDOWN_WAIT_S"] ?? 600) * 1000;
const busyReasons = (): string[] => {
  const out: string[] = [];
  const plan = plans.active;
  // A step only watching a file the machine plays doesn't hold the stop: the plan re-attaches after.
  if (plan?.status === "running" && !plans.watchingFile) out.push(`plan "${plan.title}" is running a step`);
  const job = jobs.state;
  if (job.phase === "uploading" || job.phase === "starting") out.push(`${job.path ?? "a file"} is ${job.phase === "uploading" ? "uploading to" : "starting on"} the machine`);
  if (copilot.busyCount > 0) out.push(`the copilot is answering (${copilot.busyCount} conversation${copilot.busyCount > 1 ? "s" : ""})`);
  return out;
};
let stopping = false;
let forceStop: () => void = () => undefined;
const forced = new Promise<void>((r) => (forceStop = r));
const onSignal = async () => {
  if (stopping) {
    forceStop();
    return;
  }
  stopping = true;
  await waitForQuiet({ busy: busyReasons, maxMs: shutdownWaitMs, log: (m) => app.log.warn(m), force: forced });
  await shutdown();
};

const shutdown = async () => {
  aiModels.stop();
  await cliBridge.close();
  machineState.stop();
  await push.stop();
  projects.close();
  await driver.stop();
  await app.close();
  store.close();
  process.exit(0);
};
process.on("SIGINT", () => void onSignal());
process.on("SIGTERM", () => void onSignal());
