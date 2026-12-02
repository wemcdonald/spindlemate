import fastifyStatic from "@fastify/static";
import fastifyWebsocket from "@fastify/websocket";
import { existsSync } from "node:fs";
import Fastify, { type FastifyInstance } from "fastify";
import {
  escapePath,
  parseFileList,
  type ClientMessage,
  type ConsoleLine,
  type EventsPage,
  type JogAxis,
  type SafetyConfig,
  type ServerMessage,
  type SessionInfo,
} from "@mc/protocol";
import type { WebSocket } from "ws";
import { MachineDriver } from "./driver.js";
import type { Store } from "./store.js";
import type { Library } from "./library.js";
import { SD_GCODE_DIR, type JobService } from "./jobs.js";
import type { Auth } from "./auth.js";
import type { CameraBroker } from "./camera.js";
import { ValidationError, WRITABLE_KEYS, type Settings, type WritableKey } from "./settings.js";

export interface AppOptions {
  driver: MachineDriver;
  store: Store;
  library: Library;
  jobs: JobService;
  settings: Settings;
  auth: Auth;
  camera: CameraBroker;
  webDist: string | undefined;
  /** Continuous jog stops if no client heartbeat for this long. */
  jogHeartbeatTimeoutMs: number;
  logger: boolean;
  /** Feature modules (copilot, MCP...) that add routes and handle their own WS messages. */
  plugins?: AppPlugin[];
  /** Non-undefined (a reason) while a plan is running: manual motion/commands are refused except Stop/Hold. */
  manualLock?: () => string | undefined;
}

/** A feature module's WS hooks. `handle` returns true when it handled the message. */
export interface AppExtension {
  handle(m: ClientMessage, reply: (m: ServerMessage) => void): Promise<boolean>;
  onConnect?(send: (m: ServerMessage) => void): void;
}
export type AppPlugin = (app: FastifyInstance, ctx: { broadcast: (m: ServerMessage) => void }) => Promise<AppExtension | undefined>;

const CONSOLE_KEEP = 500;

/**
 * Shorten a relative step jog so it ends inside the travel envelope (with a 0.001 mm margin).
 * Returns 0 when the axis is already at (or past) the limit in that direction. A/B pass through.
 */
export function clampJog(axis: JogAxis, distance: number, mpos: { x: number; y: number; z: number } | undefined, travel: SafetyConfig["travel"] | undefined): number {
  if (!travel || !mpos || (axis !== "x" && axis !== "y" && axis !== "z")) return distance;
  const cur = mpos[axis];
  const lo = travel.min[axis] + 0.001;
  const hi = travel.max[axis] - 0.001;
  // Never extend a move, only shorten it; outside the envelope, moving back in is unrestricted.
  const target = distance > 0 ? Math.min(cur + distance, Math.max(cur, hi)) : Math.max(cur + distance, Math.min(cur, lo));
  return Math.round((target - cur) * 1000) / 1000;
}
/** Client messages that move the machine or change its state; refused while a plan runs. */
const MANUAL = new Set<ClientMessage["type"]>(["command", "home", "unlock", "jogStep", "jogStart", "runLibraryFile", "runSdFile", "jobResume", "override", "deleteSdFile"]);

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
    const r = auth.check({ cookie: req.headers.cookie, authorization: req.headers.authorization });
    if (!r.ok) return reply.code(r.status).send({ error: r.error });
  });
  app.addContentTypeParser("application/octet-stream", { parseAs: "buffer" }, (_req, body, done) => done(null, body));

  const clients = new Set<WebSocket>();
  const consoleBuf: ConsoleLine[] = [];
  const broadcast = (m: ServerMessage) => {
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
    const ext = await plugin(app, { broadcast });
    if (ext) extensions.push(ext);
  }

  // --- driver -> clients ---
  let lastHomed: boolean | undefined = driver.homed;
  driver.on("status", (status) => {
    broadcast({ type: "status", status });
    if (driver.homed !== lastHomed) {
      lastHomed = driver.homed;
      broadcast({ type: "homed", homed: driver.homed });
      store.log("machine", "homed", { homed: driver.homed });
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
  jobs.on("notify", (level, title, body) => {
    store.log("server", "notify", { level, title, body });
    broadcast({ type: "notify", level, title, body });
  });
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
  let jogOwner: WebSocket | undefined;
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
  app.get("/api/settings", async () => settings.publicView());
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
      handle(socket, msg).catch((e: Error) => {
        socket.send(JSON.stringify({ type: "error", message: e.message } satisfies ServerMessage));
        pushConsole({ ts: Date.now(), dir: "error", source: undefined, text: e.message });
      });
    });
  });

  async function handle(socket: WebSocket, m: ClientMessage): Promise<void> {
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
        await driver.jogStart(m.axis, m.direction, m.feed, "ui");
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
