import { buildRoutine } from "../routines.js";
import type { PlanInput } from "@mc/protocol";
import type { FastifyInstance } from "fastify";
import type { ClientMessage, Plan, ServerMessage } from "@mc/protocol";
import type { AppExtension } from "../app.js";
import { summaryOf } from "./conversations.js";
import type { Copilot } from "./copilot.js";

/** The PlanService actions the UI drives. */
export interface PlanActions {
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
 * HTTP: GET /api/conversations, GET /api/conversations/:id, GET /api/plans, GET /api/plans/:id.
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
  app.get("/api/plans", async () => plans.list(50));

  return {
    onConnect(send) {
      send({ type: "plans", plans: plans.list(20) });
      send({ type: "conversations", conversations: copilot.conversations.list() });
    },
    async handle(m: ClientMessage, reply) {
      switch (m.type) {
        case "copilotSend": {
          const text = m.text.trim();
          if (!text) throw new Error("Empty message");
          // Runs in the background; progress streams as `copilot` events.
          void copilot.send(m.conversationId, text).catch((e: Error) => reply({ type: "error", message: e.message }));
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
          const p = await plans.submit(buildRoutine(m.routine), "ui");
          if (p.status === "rejected") {
            reply({ type: "notify", level: "error", title: "Not started: the safety check refused it", body: p.message });
            return true;
          }
          if (m.start === true && p.status === "proposed") {
            try {
              // Will pressed the button with these values in front of him: that is the approval, and the first step's question
              await plans.approve(p.id, "ui", { confirmFirst: true });
            } catch (e) {
              reply({ type: "notify", level: "error", title: "Not started", body: `${e instanceof Error ? e.message : String(e)}. The plan is waiting in the Now bar.` });
            }
          }
          return true;
        }
        default:
          return false;
      }
    },
  };
}
