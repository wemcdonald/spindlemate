import fastifyStatic from "@fastify/static";
import fastifyWebsocket from "@fastify/websocket";
import { existsSync } from "node:fs";
import Fastify, { type FastifyInstance, type FastifyReply } from "fastify";
import {
  AI_PROVIDERS,
  escapePath,
  goToBlock,
  goToLines,
  goToWorkTarget,
  outsideTravel,
  parseFileList,
  workToMachineXY,
  type AiProvider,
  type ClientMessage,
  type ConsoleLine,
  type EventsPage,
  type ServerMessage,
  type SessionInfo,
} from "@spindlemate/protocol";
import type { WebSocket } from "ws";
import { MachineDriver } from "./driver.js";
import { clampJog } from "makera-z1";
import type { Store } from "./store.js";
import type { Library } from "./library.js";
import { SD_GCODE_DIR, type JobService } from "./jobs.js";
import type { Auth } from "./auth.js";
import type { CameraBroker } from "./camera.js";
import { keySource, validateAi, ValidationError, WRITABLE_KEYS, type Settings, type WritableKey } from "./settings.js";
import { fetchModels, offlineModels, plainAiError, testConnection, type AdminDeps } from "./copilot/admin.js";
import { SubscriptionStatus } from "./copilot/cli/status.js";
import { effectiveFor } from "./copilot/factory.js";
import { ModelCache } from "./copilot/models.js";
import { ConfigBusyError, ConfigRequestError, type MachineConfigService } from "./machineConfig.js";
import { toolChangeLine, toolContinueLine, toolMeasureLine, type ToolContext } from "./toolChange.js";

export interface AppOptions {
  driver: MachineDriver;
  store: Store;
  library: Library;
  jobs: JobService;
  settings: Settings;
  /** tests: stand-ins for the AI provider clients behind Settings → Copilot */
  aiAdmin?: AdminDeps;
  /** Each provider's model list (main.ts shares it with the copilot); one on the store's db when omitted. */
  aiModels?: ModelCache;
  /** Claude Code / Codex installed and signed in? (Settings → Copilot, subscription access) */
  subscriptions?: SubscriptionStatus;
  auth: Auth;
  camera: CameraBroker;
  webDist: string | undefined;
  /** Continuous jog stops if no client heartbeat for this long. */
  jogHeartbeatTimeoutMs: number;
  logger: boolean;
  /** Feature modules (copilot, MCP...) that add routes and handle their own WS messages. */
  plugins?: AppPlugin[];
  /** Reads and writes /sd/config.txt (Settings → Camera). Routes are left out without it. */
  machineConfig?: MachineConfigService;
  /** Non-undefined (a reason) while a plan is running: manual motion/commands are refused except Stop/Hold. */
  manualLock?: () => string | undefined;
}

/** A feature module's WS hooks. `handle` returns true when it handled the message. */
export interface AppExtension {
  handle(m: ClientMessage, reply: (m: ServerMessage) => void): Promise<boolean>;
  onConnect?(send: (m: ServerMessage) => void): void;
}
export interface PluginContext {
  broadcast: (m: ServerMessage) => void;
  /** Calls `fn` with every message the browsers get, from now on. */
  observe: (fn: (m: ServerMessage) => void) => void;
  /** Runs a client message as if a browser had sent it, with the same checks. Resolves to the replies; throws what a browser would be told. */
  dispatch: (m: ClientMessage) => Promise<ServerMessage[]>;
  /** Someone is at a browser now (see the `presence` message). */
  present: () => boolean;
}
export type AppPlugin = (app: FastifyInstance, ctx: PluginContext) => Promise<AppExtension | undefined>;

/** Where a client message came from: a browser's socket, or `dispatch`. */
interface Client {
  send(data: string): void;
}

const CONSOLE_KEEP = 500;

/** Client messages that move the machine or change its state; refused while a plan runs. */
const MANUAL = new Set<ClientMessage["type"]>(["command", "home", "unlock", "jogStep", "jogStart", "runLibraryFile", "runSdFile", "jobResume", "override", "deleteSdFile", "toolChange", "toolMeasure", "goTo"]);

export async function buildApp(o: AppOptions): Promise<FastifyInstance> {
  const { driver, store, library, jobs, settings, auth, camera } = o;
  const app = Fastify({ logger: o.logger, bodyLimit: 64 * 1024 * 1024 });
  await app.register(fastifyWebsocket);

  // --- auth guard: all /api/* (except login/session/health) and the /ws upgrades ---
  const OPEN_PATHS = new Set(["/api/login", "/api/session", "/api/health"]);
  const isSecure = (req: { headers: Record<string, string | string[] | undefined>; raw: { socket: unknown } }): boolean =>
    req.headers["x-forwarded-proto"] === "https" || (req.raw.socket as { encrypted?: boolean }).encrypted === true;
  app.addHook("onRequest", async (req, reply) => {
    const path = req.url.split("?")[0] ?? "";
    const guarded = path.startsWith("/api/") || path === "/ws" || path.startsWith("/ws/");
    if (!guarded || OPEN_PATHS.has(path)) return;
    const r = auth.check({ cookie: req.headers.cookie, authorization: req.headers.authorization, path });
    if (!r.ok) return reply.code(r.status).send({ error: r.error });
  });
  app.addContentTypeParser("application/octet-stream", { parseAs: "buffer" }, (_req, body, done) => done(null, body));

  const clients = new Set<WebSocket>();
  const consoleBuf: ConsoleLine[] = [];
  const observers: ((m: ServerMessage) => void)[] = [];
  /** The browsers someone is using, and when each last said so (once a minute, while it's true). */
  const active = new Map<WebSocket, number>();
  const broadcast = (m: ServerMessage) => {
    for (const fn of observers) fn(m);
    const s = JSON.stringify(m);
    for (const c of clients) if (c.readyState === 1) c.send(s);
  };
  const pushConsole = (line: ConsoleLine) => {
    consoleBuf.push(line);
    if (consoleBuf.length > CONSOLE_KEEP) consoleBuf.shift();
    broadcast({ type: "console", line });
  };

  const extensions: AppExtension[] = [];
  for (const plugin of o.plugins ?? []) {
    const ext = await plugin(app, {
      broadcast,
      observe: (fn) => observers.push(fn),
      present: () => [...active.values()].some((at) => Date.now() - at < 90_000),
      dispatch: async (m) => {
        const replies: ServerMessage[] = [];
        await handle({ send: (d) => replies.push(JSON.parse(d) as ServerMessage) }, m);
        return replies;
      },
    });
    if (ext) extensions.push(ext);
  }

  // --- driver -> clients ---
  let lastHomed: boolean | undefined = driver.homed;
  driver.on("status", (status) => {
    broadcast({ type: "status", status });
    if (driver.homed !== lastHomed) {
      lastHomed = driver.homed;
      broadcast({ type: "homed", homed: driver.homed, restored: driver.homedRestored });
      store.log("machine", "homed", { homed: driver.homed, restored: driver.homedRestored });
    }
  });
  driver.on("diagnose", (diagnose) => broadcast({ type: "diagnose", diagnose }));
  driver.on("text", (text) => pushConsole({ ts: Date.now(), dir: "in", source: undefined, text }));
  driver.on("sent", (text, source) => {
    pushConsole({ ts: Date.now(), dir: "out", source, text });
    if (source !== "server") store.log(source, "command", { line: text });
  });
  driver.on("log", (text) => pushConsole({ ts: Date.now(), dir: "info", source: undefined, text }));
  const sendConnection = () =>
    broadcast({ type: "connection", connection: driver.connection, identity: driver.identity, discovered: driver.discovered });
  driver.on("connection", (c) => {
    store.log("server", "connection", { state: c });
    sendConnection();
  });
  driver.on("discovered", () => sendConnection());
  let lastAlarm: number | undefined;
  driver.on("status", (s) => {
    if (s.haltReason !== lastAlarm) {
      lastAlarm = s.haltReason;
      if (s.haltReason !== undefined) store.log("machine", "alarm", { code: s.haltReason, state: s.state });
    }
  });

  // --- jobs + library ---
  jobs.on("job", (job) => broadcast({ type: "job", job }));
  jobs.on("notify", (level, title, body, topic) => {
    store.log("server", "notify", { level, title, body, topic });
    broadcast({ type: "notify", level, title, body, ...(topic ? { topic } : {}) });
  });
  jobs.on("resolved", (topic) => broadcast({ type: "notifyResolved", topic }));
  const sendLibrary = () => broadcast({ type: "library", files: library.list() });

  app.post("/api/files", async (req, reply) => {
    const name = String(req.headers["x-filename"] ?? "upload.nc");
    const body = req.body;
    if (!(body instanceof Buffer) || body.length === 0) return reply.code(400).send({ error: "send raw bytes as application/octet-stream" });
    const file = library.add(decodeURIComponent(name), new Uint8Array(body));
    store.log("ui", "file_added", { id: file.id, name: file.name, size: file.size });
    sendLibrary();
    return file;
  });
  app.get("/api/files", async () => library.list());
  app.get<{ Params: { id: string } }>("/api/files/:id/content", async (req, reply) => {
    if (!library.get(req.params.id)) return reply.code(404).send({ error: "not found" });
    return reply.type("text/plain").send(Buffer.from(library.bytes(req.params.id)));
  });

  // --- jog heartbeat watchdog ---
  let lastHeartbeat = 0;
  let jogOwner: Client | undefined;
  const hb = setInterval(() => {
    if (jogOwner && Date.now() - lastHeartbeat > o.jogHeartbeatTimeoutMs) {
      jogOwner = undefined;
      driver.jogStop("server");
      pushConsole({ ts: Date.now(), dir: "info", source: undefined, text: "Jog stopped: client heartbeat lost" });
    }
  }, 100);
  app.addHook("onClose", async () => {
    clearInterval(hb);
    camera.close();
  });

  app.get("/api/health", async () => ({ ok: true, connection: driver.connection, readOnly: driver.opts.readOnly }));
  app.get("/api/machine", async () => ({
    connection: driver.connection,
    identity: driver.identity,
    discovered: driver.discovered,
    status: driver.lastStatus,
    readOnly: driver.opts.readOnly,
    homed: driver.homed,
  }));
  app.get<{ Querystring: { before?: string; limit?: string; type?: string; source?: string } }>("/api/events", async (req): Promise<EventsPage> => {
    const q = req.query;
    const before = q.before !== undefined && Number.isFinite(Number(q.before)) ? Number(q.before) : undefined;
    const limit = Math.min(500, Math.max(1, Math.floor(Number(q.limit ?? 50)) || 50));
    const rows = store.page({ before, limit: limit + 1, type: q.type || undefined, source: q.source || undefined });
    const events = rows.slice(0, limit);
    return {
      events,
      nextBefore: rows.length > limit ? events[events.length - 1]?.id : undefined,
      types: store.distinct("type"),
      sources: store.distinct("source"),
    };
  });

  // --- auth endpoints ---
  const sessionInfo = (cookie: string | undefined): SessionInfo => ({
    authRequired: auth.passwordSet,
    loggedIn: !auth.passwordSet || auth.hasSession(cookie),
  });
  app.get("/api/session", async (req) => sessionInfo(req.headers.cookie));
  app.post<{ Body: { password?: unknown } }>("/api/login", async (req, reply) => {
    if (!auth.passwordSet) return reply.code(400).send({ error: "no password is set" });
    if (auth.throttled) return reply.code(429).send({ error: "too many failed attempts, wait a minute" });
    const pw = req.body?.password;
    const cookie = typeof pw === "string" ? await auth.login(pw) : undefined;
    if (!cookie) {
      store.log("ui", "login_failed", { ip: req.ip });
      return reply.code(401).send({ error: "wrong password" });
    }
    store.log("ui", "login", { ip: req.ip });
    void reply.header("set-cookie", auth.cookieHeader(cookie, isSecure(req)));
    return { ok: true };
  });
  // The iOS app signs its web view in with the phone's own token, so it never asks for the password again.
  app.post("/api/session/device", async (req, reply) => {
    if (!auth.deviceOf(req.headers.authorization)) return reply.code(401).send({ error: "unknown device" });
    void reply.header("set-cookie", auth.cookieHeader(auth.createSession(), isSecure(req)));
    return { ok: true };
  });
  app.post("/api/logout", async (req, reply) => {
    auth.logout(req.headers.cookie);
    void reply.header("set-cookie", auth.clearCookieHeader(isSecure(req)));
    return { ok: true };
  });
  // Guarded: allowed with no password set (first-time setup) or when logged in.
  app.post<{ Body: { password?: unknown } }>("/api/password", async (req, reply) => {
    const pw = req.body?.password;
    if (typeof pw !== "string") return reply.code(400).send({ error: "password required" });
    try {
      auth.setPassword(pw);
    } catch (e) {
      return reply.code(400).send({ error: (e as Error).message });
    }
    store.log("ui", "password_set", {});
    void reply.header("set-cookie", auth.cookieHeader(auth.createSession(), isSecure(req))); // keep this browser signed in
    broadcast({ type: "settings", settings: settings.publicView() });
    return { ok: true };
  });

  // --- settings ---
  // subscription CLIs' status (cached about a minute): asked before the settings go out, briefly
  const subscriptions = o.subscriptions ?? new SubscriptionStatus();
  settings.subscriptionStatus = (cli) => subscriptions.get(cli);
  subscriptions.onChange = () => broadcast({ type: "settings", settings: settings.publicView() });
  app.get("/api/settings", async () => {
    await Promise.race([subscriptions.freshAll(), new Promise((r) => setTimeout(r, 3000).unref())]);
    return settings.publicView();
  });
  app.put<{ Params: { key: string } }>("/api/settings/:key", async (req, reply) => {
    const key = req.params.key;
    if (!(WRITABLE_KEYS as readonly string[]).includes(key)) return reply.code(404).send({ error: `unknown or read-only setting: ${key}` });
    try {
      settings.put(key as WritableKey, req.body);
    } catch (e) {
      if (e instanceof ValidationError) return reply.code(400).send({ error: e.message });
      throw e;
    }
    // Never log the API key.
    store.log("ui", "settings_changed", { key });
    const view = settings.publicView();
    broadcast({ type: "settings", settings: view });
    return view;
  });

  // --- the Z1's own config.txt (Settings → Camera) ---
  const mc = o.machineConfig;
  if (mc) {
    const configError = (e: unknown, reply: FastifyReply) => {
      const message = e instanceof Error ? e.message : String(e);
      return reply.code(e instanceof ConfigRequestError ? 400 : e instanceof ConfigBusyError ? 409 : 502).send({ error: message });
    };
    app.get<{ Querystring: { key?: string | string[] } }>("/api/machine-config", async (req, reply) => {
      const q = req.query.key;
      const keys = (Array.isArray(q) ? q : q === undefined ? [] : [q]).flatMap((k) => k.split(",")).filter(Boolean);
      if (keys.length === 0) return reply.code(400).send({ error: "give at least one key" });
      try {
        return { values: await mc.read(keys) };
      } catch (e) {
        return configError(e, reply);
      }
    });
    app.put<{ Body: { key?: unknown; value?: unknown } }>("/api/machine-config", async (req, reply) => {
      const { key, value } = req.body ?? {};
      if (typeof key !== "string" || (typeof value !== "string" && typeof value !== "number")) return reply.code(400).send({ error: "body must be {key, value}" });
      try {
        return await mc.write(key, String(value));
      } catch (e) {
        return configError(e, reply);
      }
    });
  }

  // --- Settings → Copilot: the provider's models, and a connection test (keys stay here) ---
  const aiModels = o.aiModels ?? new ModelCache({ store, fetch: (s) => fetchModels(s, o.aiAdmin), plainError: plainAiError });
  settings.resolveModel = (p, m) => aiModels.resolve(p, m);
  const isProvider = (v: unknown): v is AiProvider => typeof v === "string" && (AI_PROVIDERS as readonly string[]).includes(v);
  // ?provider= (default: the active one), ?baseUrl= (a draft address: asked without caching), ?refresh=1
  app.get<{ Querystring: { provider?: string; baseUrl?: string; refresh?: string } }>("/api/ai/models", async (req) => {
    const stored = settings.get("ai");
    const provider = isProvider(req.query.provider) ? req.query.provider : stored.provider;
    const s = effectiveFor(stored, provider, process.env, settings.resolveModel);
    // a subscription without a key to list with: the same tiers, from the cache or the built-in list
    if (s.access === "subscription" && keySource(provider, stored.providers[provider], process.env).keySource === "none") return offlineModels(s, aiModels.cached(provider));
    const draft = req.query.baseUrl !== undefined ? req.query.baseUrl.trim() || undefined : s.baseUrl;
    if (draft !== s.baseUrl) return aiModels.list({ ...s, baseUrl: draft }, { cache: false });
    return aiModels.list(s, { force: req.query.refresh === "1" });
  });
  app.post<{ Body: unknown }>("/api/ai/test", async (req, reply) => {
    const stored = settings.get("ai");
    let draft = stored;
    const body = req.body;
    let provider = stored.provider;
    if (typeof body === "object" && body !== null && Object.keys(body).length > 0) {
      try {
        draft = validateAi({ ...body, activate: true }, stored);
      } catch (e) {
        if (e instanceof ValidationError) return reply.code(400).send({ error: e.message });
        throw e;
      }
      provider = draft.provider;
    }
    const r = await testConnection(effectiveFor(draft, provider, process.env, settings.resolveModel), o.aiAdmin);
    store.log("ui", "ai.test", { ok: r.ok, model: r.model, ms: r.ms, error: r.error });
    return r;
  });

  // --- camera viewers: binary JPEG frames, JSON text for status ---
  app.get("/ws/camera", { websocket: true }, (socket) => {
    const unsubscribe = camera.subscribe(socket);
    socket.on("close", unsubscribe);
    socket.on("error", () => undefined);
  });

  app.get("/ws", { websocket: true }, (socket) => {
    clients.add(socket);
    const hello: ServerMessage = {
      type: "hello",
      readOnly: driver.opts.readOnly,
      homed: driver.homed,
      homedRestored: driver.homedRestored,
      connection: driver.connection,
      identity: driver.identity,
      status: driver.lastStatus,
      diagnose: driver.lastDiagnose,
      console: consoleBuf.slice(-200),
      library: library.list(),
      job: jobs.state,
    };
    socket.send(JSON.stringify(hello));
    for (const x of extensions) x.onConnect?.((m) => socket.send(JSON.stringify(m)));
    socket.on("close", () => {
      clients.delete(socket);
      active.delete(socket);
      if (jogOwner === socket) {
        jogOwner = undefined;
        driver.jogStop("server");
      }
    });
    socket.on("message", (raw) => {
      let msg: ClientMessage;
      try {
        msg = JSON.parse(String(raw)) as ClientMessage;
      } catch {
        return;
      }
      if (msg.type === "presence") {
        if (msg.active) active.set(socket, Date.now());
        else active.delete(socket);
        return;
      }
      handle(socket, msg).catch((e: Error) => {
        socket.send(JSON.stringify({ type: "error", message: e.message } satisfies ServerMessage));
        pushConsole({ ts: Date.now(), dir: "error", source: undefined, text: e.message });
      });
    });
  });

  const toolContext = (): ToolContext => ({ status: driver.lastStatus, homed: driver.homed, jobActive: jobs.active });

  async function handle(socket: Client, m: ClientMessage): Promise<void> {
    const lock = MANUAL.has(m.type) ? o.manualLock?.() : undefined;
    if (lock) throw new Error(`${lock}: manual control is locked (use Stop or Hold)`);
    switch (m.type) {
      case "command":
        await driver.command(m.line, "ui");
        return;
      case "realtime":
        driver.realtime(m.action, "ui");
        return;
      case "home":
        await driver.home("ui");
        return;
      case "unlock":
        await driver.unlock("ui");
        return;
      case "jogStep": {
        // Clamp to the soft-limit envelope: a step past it trips alarm 10 on the Z1 (seen at home, Y+1).
        const d = clampJog(m.axis, m.distance, driver.lastStatus?.mpos, settings.get("safety").travel);
        if (d === 0) throw new Error(`Jog refused: ${m.axis.toUpperCase()} is at its travel limit`);
        await driver.jogStep(m.axis, d, m.feed, "ui");
        return;
      }
      case "jogStart":
        lastHeartbeat = Date.now();
        jogOwner = socket;
        await driver.jogStart(m.axis, m.direction, m.feed, "ui", settings.get("safety").travel);
        return;
      case "jogStop":
        jogOwner = undefined;
        driver.jogStop("ui");
        return;
      case "heartbeat":
        if (jogOwner === socket) lastHeartbeat = Date.now();
        return;
      case "diagnose":
        await driver.command("diagnose", "ui");
        return;
      case "listFiles": {
        const lines = await driver.command(`ls -s ${m.dir}`, "ui");
        socket.send(JSON.stringify({ type: "files", dir: m.dir, entries: parseFileList(lines.join("\n")) } satisfies ServerMessage));
        return;
      }
      case "release":
        driver.release();
        return;
      case "reconnect":
        driver.reconnect();
        return;
      case "runLibraryFile":
        await jobs.runLibraryFile(m.id, "ui");
        return;
      case "runSdFile":
        await jobs.runSdFile(m.path, "ui");
        return;
      case "jobPause":
        await jobs.pause("ui");
        return;
      case "jobResume":
        await jobs.resume("ui");
        return;
      case "jobAbort":
        await jobs.abort("ui");
        return;
      case "deleteLibraryFile":
        library.remove(m.id);
        sendLibrary();
        return;
      case "deleteSdFile": {
        if (!m.path.startsWith(`${SD_GCODE_DIR}/`)) throw new Error(`Only files under ${SD_GCODE_DIR} can be deleted`);
        if (driver.opts.readOnly) throw new Error("Refused in read-only mode: delete");
        await driver.command(`rm ${escapePath(m.path)}`, "ui", { expectReply: false });
        return;
      }
      case "toolChange":
        await driver.command(toolChangeLine(m.tool, toolContext()), "ui");
        return;
      case "toolMeasure":
        await driver.command(toolMeasureLine(toolContext()), "ui");
        return;
      case "toolContinue":
        // Not in MANUAL: it answers the machine's own wait, so it works while a plan or job runs.
        await driver.command(toolContinueLine(toolContext()), "ui");
        return;
      case "goTo": {
        const why = goToBlock({ state: driver.lastStatus?.state, homed: driver.homed, jobActive: jobs.active });
        if (why) throw new Error(`Go to refused: ${why}`);
        const safety = settings.get("safety");
        // work home / a work X/Y: where it lands in machine coordinates must be on the machine
        // (an unset work origin is machine 0,0, past the X/Y limits)
        const work = goToWorkTarget(m);
        if (work) {
          const at = workToMachineXY(work.x, work.y, driver.lastStatus?.mpos, driver.lastStatus?.wpos);
          const out = at && outsideTravel(at, safety.travel);
          if (out) throw new Error(`Go to refused: ${out}${m.target === "workHome" ? " (is the work origin set?)" : ""}`);
        }
        for (const line of goToLines({ target: m.target, x: m.x, y: m.y }, safety.clearanceZ)) await driver.command(line, "ui");
        return;
      }
      case "override": {
        const pct = Math.round(m.percent);
        if (!(pct >= 10 && pct <= 200)) throw new Error("Override must be 10-200%");
        await driver.command(`${m.kind === "feed" ? "M220" : "M223"} S${pct}`, "ui", { expectReply: false });
        return;
      }
    }
    for (const x of extensions) if (await x.handle(m, (r) => socket.send(JSON.stringify(r)))) return;
  }

  if (o.webDist && existsSync(o.webDist)) {
    await app.register(fastifyStatic, { root: o.webDist });
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith("/api") || req.url.startsWith("/ws")) return reply.code(404).send({ error: "not found" });
      return reply.sendFile("index.html");
    });
  }
  return app;
}
