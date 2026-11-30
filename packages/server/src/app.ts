import fastifyStatic from "@fastify/static";
import fastifyWebsocket from "@fastify/websocket";
import { existsSync } from "node:fs";
import Fastify, { type FastifyInstance } from "fastify";
import { parseFileList, type ClientMessage, type ConsoleLine, type ServerMessage } from "@mc/protocol";
import type { WebSocket } from "ws";
import { MachineDriver } from "./driver.js";
import type { Store } from "./store.js";

export interface AppOptions {
  driver: MachineDriver;
  store: Store;
  webDist: string | undefined;
  /** Continuous jog stops if no client heartbeat for this long. */
  jogHeartbeatTimeoutMs: number;
  logger: boolean;
}

const CONSOLE_KEEP = 500;

export async function buildApp(o: AppOptions): Promise<FastifyInstance> {
  const { driver, store } = o;
  const app = Fastify({ logger: o.logger });
  await app.register(fastifyWebsocket);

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

  // --- driver -> clients ---
  driver.on("status", (status) => broadcast({ type: "status", status }));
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
  app.addHook("onClose", async () => clearInterval(hb));

  app.get("/api/health", async () => ({ ok: true, connection: driver.connection, readOnly: driver.opts.readOnly }));
  app.get("/api/machine", async () => ({
    connection: driver.connection,
    identity: driver.identity,
    discovered: driver.discovered,
    status: driver.lastStatus,
    readOnly: driver.opts.readOnly,
  }));
  app.get("/api/events", async () => store.recent(200));

  app.get("/ws", { websocket: true }, (socket) => {
    clients.add(socket);
    const hello: ServerMessage = {
      type: "hello",
      readOnly: driver.opts.readOnly,
      connection: driver.connection,
      identity: driver.identity,
      status: driver.lastStatus,
      diagnose: driver.lastDiagnose,
      console: consoleBuf.slice(-200),
    };
    socket.send(JSON.stringify(hello));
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
      case "jogStep":
        await driver.jogStep(m.axis, m.distance, m.feed, "ui");
        return;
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
    }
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
