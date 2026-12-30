import { describe, expect, it } from "vitest";
import type { Plan, ServerMessage } from "@spindlemate/protocol";
import Fastify from "fastify";
import type { Copilot } from "../src/copilot/copilot.js";
import { registerCopilot, type PlanActions } from "../src/copilot/register.js";

function rig(active?: Partial<Plan>) {
  const calls: string[] = [];
  let release: () => void = () => undefined;
  const plans = {
    active: active as Plan | undefined,
    submit: async () => {
      calls.push("submit");
      await new Promise<void>((r) => (release = r));
      return { id: "p1", status: "proposed" } as Plan;
    },
    approve: async () => (calls.push("approve"), {} as Plan),
    on: () => undefined,
    list: () => [],
  } as unknown as PlanActions;
  const copilot = { on: () => undefined, conversations: { list: () => [] } } as unknown as Copilot;
  const ext = registerCopilot(Fastify(), { broadcast: () => undefined, copilot, plans });
  const said: ServerMessage[] = [];
  const press = () => ext.handle({ type: "routineSubmit", routine: { routine: "probeZ", opts: { fromHere: true, maxDepth: 30 } }, start: true }, (m) => said.push(m));
  return { calls, said, press, release: () => release() };
}

describe("pressing Probe Z", () => {
  it("twice in a row starts one, and says so", async () => {
    const r = rig();
    const first = r.press();
    await r.press();
    r.release();
    await first;
    expect(r.calls).toEqual(["submit", "approve"]);
    expect(r.said).toMatchObject([{ type: "notify", level: "warning", title: "Not started: one is already open" }]);
  });

  it("while a plan waits for an answer names that plan, and submits nothing", async () => {
    const r = rig({ title: "Probe Z", status: "paused" });
    await r.press();
    expect(r.calls).toEqual([]);
    expect(r.said).toMatchObject([{ body: '"Probe Z" is waiting for you. Answer it in the Now bar first.' }]);
  });
});
