import type { FastifyInstance, FastifyRequest } from "fastify";
import type { PushActionId, PushInfo, PushPrefs } from "@spindlemate/protocol";
import type { PluginContext } from "../app.js";
import type { Auth } from "../auth.js";
import type { DeviceInput, PushService } from "./service.js";

const str = (v: unknown, max: number): string | undefined => (typeof v === "string" && v.trim() !== "" ? v.trim().slice(0, max) : undefined);
const hex = (v: unknown): string | undefined => (typeof v === "string" && /^[0-9a-fA-F]{32,512}$/.test(v) ? v.toLowerCase() : undefined);

function deviceInput(b: Record<string, unknown> | null | undefined): DeviceInput | undefined {
  const topic = str(b?.["topic"], 155);
  if (!topic || !/^[A-Za-z0-9.-]+$/.test(topic)) return undefined;
  return { name: str(b?.["name"], 60) ?? "iPhone", model: str(b?.["model"], 60), token: hex(b?.["token"]), env: b?.["env"] === "production" ? "production" : "sandbox", topic };
}

/**
 * Phone notifications over HTTP. The app registers with the browser session it signed in with and
 * gets a token of its own, good for these routes only (auth.ts).
 */
export function registerPush(app: FastifyInstance, push: PushService, auth: Auth, ctx: PluginContext, log: (type: string, payload: unknown) => void): undefined {
  auth.devices = push;
  ctx.observe((m) => push.observe(m));
  const phone = (req: FastifyRequest) => auth.deviceOf(req.headers.authorization);

  app.get("/api/push", async (): Promise<PushInfo> => ({ configured: push.configured, devices: push.list() }));

  app.post<{ Body: Record<string, unknown> }>("/api/push/devices", async (req, reply) => {
    const input = deviceInput(req.body);
    if (!input) return reply.code(400).send({ error: "topic is required" });
    const id = phone(req);
    if (id) {
      push.update(id, input);
      return { id };
    }
    const d = push.register(input);
    log("push.phone_added", { id: d.id, name: input.name });
    return d;
  });

  app.patch<{ Params: { id: string }; Body: { prefs?: Partial<PushPrefs> } }>("/api/push/devices/:id", async (req, reply) => {
    if (!push.setPrefs(req.params.id, req.body?.prefs ?? {})) return reply.code(404).send({ error: "unknown phone" });
    return { ok: true };
  });

  app.delete<{ Params: { id: string } }>("/api/push/devices/:id", async (req) => {
    push.remove(req.params.id);
    log("push.phone_removed", { id: req.params.id });
    return { ok: true };
  });

  app.post<{ Params: { id: string } }>("/api/push/devices/:id/test", async (req, reply) => {
    if (!push.configured) return reply.code(409).send({ error: "The server has no Apple push key" });
    if (!push.test(req.params.id)) return reply.code(409).send({ error: "That phone hasn't allowed notifications" });
    return { ok: true };
  });

  app.put<{ Body: { startToken?: unknown; updateToken?: unknown; key?: unknown } }>("/api/push/live", async (req, reply) => {
    const id = phone(req);
    if (!id) return reply.code(401).send({ error: "unknown device" });
    push.liveTokens(id, { startToken: hex(req.body?.startToken), updateToken: hex(req.body?.updateToken), key: str(req.body?.key, 80) });
    return { ok: true };
  });

  app.get("/api/push/waiting", async () => push.waiting());

  app.post<{ Body: { key?: unknown; action?: unknown } }>("/api/push/answer", async (req, reply) => {
    const key = str(req.body?.key, 200);
    const action = str(req.body?.action, 20) as PushActionId | undefined;
    const message = key && action ? push.answer(key, action) : undefined;
    if (!message) return reply.code(409).send({ error: "That was already dealt with." });
    log("push.answer", { key, action, message: message.type });
    try {
      const refused = (await ctx.dispatch(message)).find((m) => (m.type === "notify" && m.level === "error") || m.type === "error");
      if (refused) return reply.code(409).send({ error: refused.type === "notify" ? [refused.title, refused.body].filter(Boolean).join(": ") : refused.type === "error" ? refused.message : "Refused" });
    } catch (e) {
      return reply.code(409).send({ error: e instanceof Error ? e.message : String(e) });
    }
    return { ok: true };
  });
  return undefined;
}
