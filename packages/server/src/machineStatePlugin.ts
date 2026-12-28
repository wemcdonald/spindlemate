/**
 * WS + HTTP wiring for MachineStateService.
 *
 * Server -> client: `toolState` and `rotary` (on connect and on every change), `offsetChange` (broadcast),
 * `readoutExplanation` (sent to the client that asked), `notify` (unexplained changes, failed probe
 * checks). Client -> server: `explainReadout`, `probeCheck`, `probeRegister`, `offsetUndo`.
 * HTTP: GET /api/tool-state, GET /api/rotary, GET /api/offset-changes?limit=&target=.
 */
import type { FastifyInstance } from "fastify";
import type { ClientMessage, Plan, ServerMessage } from "@spindlemate/protocol";
import type { AppExtension } from "./app.js";
import type { MachineStateService } from "./machineState.js";

export interface MachineStateWiring {
  broadcast: (m: ServerMessage) => void;
  state: MachineStateService;
  plans: { readonly active: Plan | undefined };
  log?: (source: string, type: string, payload: unknown) => void;
}

export function registerMachineState(app: FastifyInstance, w: MachineStateWiring): AppExtension {
  const { state, broadcast } = w;
  state.on("toolState", (tool, probe) => broadcast({ type: "toolState", tool, probe }));
  state.on("rotary", (rotary) => broadcast({ type: "rotary", rotary }));
  state.on("offsetChange", (change) => {
    broadcast({ type: "offsetChange", change });
    broadcast({ type: "zRebased", origins: state.zRebased() });
  });
  state.on("notify", (level, title, body, topic) => {
    w.log?.("server", "notify", { level, title, body, topic });
    broadcast({ type: "notify", level, title, body, ...(topic ? { topic } : {}) });
  });
  state.on("resolved", (topic) => broadcast({ type: "notifyResolved", topic }));

  app.get("/api/tool-state", async () => ({ tool: state.tool, probe: state.probe, activeWcs: state.activeWcs }));
  app.get("/api/rotary", async () => state.rotary);
  app.get<{ Querystring: { limit?: string; target?: string } }>("/api/offset-changes", async (req) => {
    const limit = Math.min(200, Math.max(1, Math.floor(Number(req.query.limit ?? 50)) || 50));
    return state.changes({ limit, ...(req.query.target ? { targets: [req.query.target] } : {}) });
  });

  const refuseWhileRunning = (what: string) => {
    const p = w.plans.active;
    if (p?.status === "running") throw new Error(`Plan "${p.title}" is running: ${what} is refused (use Stop or Hold)`);
  };

  return {
    onConnect(send) {
      send({ type: "toolState", tool: state.tool, probe: state.probe });
      send({ type: "rotary", rotary: state.rotary });
      send({ type: "zRebased", origins: state.zRebased() });
    },
    async handle(m: ClientMessage, reply) {
      switch (m.type) {
        case "explainReadout":
          reply({ type: "readoutExplanation", explanation: await state.explainReadout(m.axis) });
          return true;
        case "probeCheck":
          refuseWhileRunning("a probe check");
          await state.probeCheck("ui"); // result goes out as a toolState broadcast
          return true;
        case "probeRegister": {
          const plan = await state.probeRegister(m.probe); // proposed plan is broadcast by the plan service
          if (plan.status === "rejected") reply({ type: "error", message: `Register probe: ${plan.message ?? "rejected"}` });
          return true;
        }
        case "offsetUndo": {
          const plan = await state.offsetUndo(m.changeId);
          if (plan.status === "rejected") reply({ type: "error", message: `Undo: ${plan.message ?? "rejected"}` });
          return true;
        }
        default:
          return false;
      }
    },
  };
}
