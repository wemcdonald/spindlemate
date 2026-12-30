import { buildRoutine } from "../routines.js";
import type { PlanInput } from "@spindlemate/protocol";
import type { FastifyInstance } from "fastify";
import type { ClientMessage, Plan, RoutineRequest, ServerMessage } from "@spindlemate/protocol";
import type { AppExtension } from "../app.js";
import { summaryOf } from "./conversations.js";
import type { Copilot } from "./copilot.js";
import { MAX_IMAGE_BYTES, MAX_IMAGES_PER_MESSAGE } from "./images.js";

/** The PlanService actions the UI drives. */
export interface PlanActions {
  /** The plan that is running or paused, if any. */
  readonly active: Plan | undefined;
  approve(id: string, by?: "ui", opts?: { confirmFirst?: boolean }): Promise<Plan>;
  decline(id: string, by?: "ui"): Plan;
  continue(id: string, by?: "ui", opts?: { skip?: boolean }): Plan;
  stop(by?: "ui"): Promise<void>;
  cancel(id: string, by?: "ui"): Promise<void>;
  submit(input: PlanInput, source: "ui"): Promise<Plan>;
  list(limit?: number): Plan[];
  pending(): Plan[];
  on(event: "plan", fn: (p: Plan) => void): unknown;
  on(event: "notify", fn: (level: "info" | "success" | "warning" | "error", title: string, body: string | undefined, topic?: string) => void): unknown;
  on(event: "resolved", fn: (topic: string) => void): unknown;
}

export interface CopilotWiring {
  broadcast: (m: ServerMessage) => void;
  copilot: Copilot;
  plans: PlanActions;
  /** Event log for plan notifications. */
  log?: (source: string, type: string, payload: unknown) => void;
}

/**
 * Copilot + plan routes and WS handling. Returns the app extension that buildApp wires into `/ws`.
 * HTTP: GET /api/conversations, GET /api/conversations/:id, POST /api/copilot/images, GET /api/copilot/images/:id, GET /api/plans, GET /api/plans/:id.
 */
export function registerCopilot(app: FastifyInstance, w: CopilotWiring): AppExtension {
  const { copilot, plans, broadcast } = w;

  copilot.on("copilot", (event) => broadcast({ type: "copilot", event }));
  plans.on("plan", (plan) => broadcast({ type: "plan", plan }));
  plans.on("notify", (level, title, body, topic) => {
    w.log?.("server", "notify", { level, title, body, topic });
    broadcast({ type: "notify", level, title, body, ...(topic ? { topic } : {}) });
  });
  plans.on("resolved", (topic) => broadcast({ type: "notifyResolved", topic }));

  app.get("/api/conversations", async () => copilot.conversations.list());
  app.get<{ Params: { id: string } }>("/api/conversations/:id", async (req, reply) => copilot.summary(req.params.id) ?? reply.code(404).send({ error: "not found" }));
  // Photos go up over HTTP first; `copilotSend` then names them by id.
  app.post("/api/copilot/images", async (req, reply) => {
    const body = req.body;
    if (!(body instanceof Buffer) || body.length === 0) return reply.code(400).send({ error: "send raw bytes as application/octet-stream" });
    if (body.length > MAX_IMAGE_BYTES) return reply.code(413).send({ error: "The photo is too big (3.5 MB at most)" });
    const id = copilot.conversations.addImage(body);
    return id === undefined ? reply.code(415).send({ error: "Not a JPEG, PNG, GIF or WebP image" }) : { id };
  });
  app.get<{ Params: { id: string } }>("/api/copilot/images/:id", async (req, reply) => {
    const i = copilot.conversations.image(req.params.id);
    if (!i) return reply.code(404).send({ error: "not found" });
    return reply.type(i.type).header("x-content-type-options", "nosniff").header("cache-control", "private, max-age=31536000, immutable").send(i.bytes);
  });
  app.get("/api/plans", async () => plans.list(50));

  let routineStarting = false;
  const submitRoutine = async (routine: RoutineRequest, start: boolean, reply: (m: ServerMessage) => void): Promise<void> => {
    const p = await plans.submit(buildRoutine(routine), "ui");
    if (p.status === "rejected") {
      reply({ type: "notify", level: "error", title: "Not started: the safety check refused it", body: p.message });
      return;
    }
    if (!start || p.status !== "proposed") return;
    try {
      // Will pressed the button with these values in front of him: that is the approval, and the first step's question
      await plans.approve(p.id, "ui", { confirmFirst: true });
    } catch (e) {
      reply({ type: "notify", level: "error", title: "Not started", body: `${e instanceof Error ? e.message : String(e)}. The plan is waiting in the Now bar.` });
    }
  };

  return {
    onConnect(send) {
      send({ type: "plans", plans: plans.list(20) });
      send({ type: "conversations", conversations: copilot.conversations.list() });
    },
    async handle(m: ClientMessage, reply) {
      switch (m.type) {
        case "copilotSend": {
          const text = m.text.trim();
          const images = m.images ?? [];
          if (!text && images.length === 0) throw new Error("Empty message");
          if (images.length > MAX_IMAGES_PER_MESSAGE) throw new Error(`At most ${MAX_IMAGES_PER_MESSAGE} photos in one message`);
          // Runs in the background; progress streams as `copilot` events.
          void copilot.send(m.conversationId, text, images).catch((e: Error) => reply({ type: "error", message: e.message }));
          return true;
        }
        case "copilotCancel":
          copilot.cancel(m.conversationId);
          return true;
        case "copilotNew": {
          const c = copilot.newConversation();
          reply({ type: "conversation", conversation: summaryOf(c), messages: [] });
          return true;
        }
        case "copilotOpen": {
          const s = copilot.summary(m.conversationId);
          if (!s) throw new Error(`No conversation ${m.conversationId}`);
          reply({ type: "conversation", ...s });
          return true;
        }
        case "copilotList":
          reply({ type: "conversations", conversations: copilot.conversations.list() });
          return true;
        case "plansList":
          reply({ type: "plans", plans: plans.list(20) });
          return true;
        case "planApprove":
          await plans.approve(m.id, "ui", { confirmFirst: m.confirmFirst === true });
          return true;
        case "planDecline":
          plans.decline(m.id, "ui");
          return true;
        case "planContinue":
          plans.continue(m.id, "ui", { skip: m.skip === true });
          return true;
        case "planStop":
          await plans.stop("ui");
          return true;
        case "planCancel":
          await plans.cancel(m.id, "ui");
          return true;
        case "routineSubmit": {
          if (m.start === true) {
            // One at a time: a second press while the first waits or runs would only leave a plan nobody sees.
            const busy = plans.active;
            if (busy || routineStarting) {
              reply({
                type: "notify",
                level: "warning",
                title: "Not started: one is already open",
                body: busy?.status === "paused" ? `"${busy.title}" is waiting for you. Answer it in the Now bar first.` : busy ? `"${busy.title}" is running.` : "The first press is starting.",
              });
              return true;
            }
            routineStarting = true;
            try {
              await submitRoutine(m.routine, true, reply);
            } finally {
              routineStarting = false;
            }
            return true;
          }
          await submitRoutine(m.routine, false, reply);
          return true;
        }
        default:
          return false;
      }
    },
  };
}
