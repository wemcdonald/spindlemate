import { afterEach, describe, expect, it } from "vitest";
import type { CopilotEvent, PlanInput } from "@spindlemate/protocol";
import { Copilot, loadSystemPrompt } from "../src/copilot/copilot.js";
import { Store } from "../src/store.js";
import { call, rig, say, StubProvider, until, type Rig, type StubMsg, type StubTool, type StubUser } from "./support/scripted.js";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

function setup(script: ConstructorParameters<typeof StubProvider>[0], opts: Parameters<typeof rig>[0] = {}) {
  const r = rig(opts);
  cleanups.push(r.cleanup);
  const provider = new StubProvider(script);
  let current = provider as StubProvider;
  const copilot = new Copilot({ store: r.store, plans: r.plans, tools: r.toolDeps, provider: () => current, approvalMode: r.approvalMode, systemPrompt: "SYSTEM v1" });
  const events: CopilotEvent[] = [];
  copilot.on("copilot", (e) => events.push(e));
  return { ...r, provider, copilot, events, swap: (p: StubProvider) => (current = p) };
}

const upPlan: PlanInput = { title: "Retract", summary: "Raise Z to the top", steps: [{ description: "Retract to clearance", gcode: ["G53 G0 Z-1"] }] };
const probePlan: PlanInput = {
  title: "Measure rod",
  summary: "Probe the rod top",
  steps: [
    { description: "Retract", gcode: ["G53 G0 Z-1"] },
    { description: "Probe down to the rod top", gcode: ["G38.2 Z-80 F100"], capture: { kind: "probe", name: "rodTop", axis: "z" } },
    { description: "Retract", gcode: ["G53 G0 Z-1"] },
  ],
};
const blockedPlan: PlanInput = { title: "Tune", summary: "Change config", steps: [{ description: "Write config", gcode: ["config-set sd x 1"] }] };

const lastTool = (h: StubMsg[]) => [...h].reverse().find((m): m is StubTool => m.role === "tool");
const users = (h: StubMsg[]) => h.filter((m): m is StubUser => m.role === "user");

describe("Copilot", () => {
  it("loads the versioned system prompt", () => {
    const p = loadSystemPrompt();
    expect(p).toMatch(/Makera Z1/);
    expect(p).toMatch(/propose_plan/);
  });

  it("assembles machine context after the cached prefix (in the user turn)", async () => {
    const { copilot, provider, store, library, driver } = setup([say("Hi")], { readOffsets: async () => ({ G54: { x: -200, y: -150, z: -60 } }) });
    driver.haltReason = 3;
    driver.state = "Alarm";
    driver.publish();
    store.log("ui", "command", { line: "$H" });
    store.log("copilot", "capture", { plan: "p1", name: "rodTop", value: -47.7, at: 1 });
    library.add("rod.nc", new TextEncoder().encode("G0 X0\nG1 Z-1\nM5\n"));

    await copilot.send(undefined, "What's going on?");
    const req = provider.requests[0]!;
    expect(req.system).toBe("SYSTEM v1");
    expect(req.tools).toEqual(expect.arrayContaining(["get_status", "get_offsets", "get_file", "get_events", "get_probe_results", "list_plans", "propose_plan"]));
    const u = users(req.history)[0]!;
    expect(u.text).toBe("What's going on?");
    const ctx = u.context!;
    expect(ctx).toMatch(/^<machine_context>/);
    expect(ctx).toMatch(/"state":"Alarm"/);
    expect(ctx).toMatch(/Probing failed/);
    expect(ctx).toMatch(/offsets: \{"G54"/);
    expect(ctx).toMatch(/ui command \{"line":"\$H"\}/);
    expect(ctx).toMatch(/recent_captures: .*rodTop/);
    expect(ctx).toMatch(/file: .*rod\.nc.*"estimatedSec":42/);
  });

  it("later turns carry only what changed since the last snapshot, in local time", async () => {
    const { copilot, provider, store } = setup([say("One"), say("Two")], { readOffsets: async () => ({ G54: { x: -200, y: -150, z: -60 } }) });
    store.log("ui", "command", { line: "$H" });
    const id = await copilot.send(undefined, "first");
    await copilot.idle(id);
    store.log("ui", "command", { line: "G0 X1" });
    await copilot.send(id, "second");
    await copilot.idle(id);
    const ctx = (n: number) => users(provider.requests[n]!.history).at(-1)!.context!;
    expect(ctx(0)).toMatch(/offsets: \{"G54"/);
    expect(ctx(0)).toMatch(/recent_events:\n.*\$H/);
    expect(ctx(0)).toMatch(/^time: \d{4}-\d\d-\d\d \d\d:\d\d:\d\d .*UTC[+-]\d\d:\d\d$/m);
    expect(ctx(1)).not.toMatch(/offsets: \{/);
    expect(ctx(1)).toMatch(/unchanged since your last snapshot: .*offsets/);
    expect(ctx(1)).toMatch(/events since your last snapshot:\n.*G0 X1/);
    expect(ctx(1)).not.toMatch(/\$H/);
  });

  it("read tools run and their results go back to the model", async () => {
    const { copilot, provider } = setup([call("get_status", {}), call("get_file", { name: "nope.nc" }), say("Idle at the top.")]);
    await copilot.send(undefined, "status?");
    expect(provider.requests).toHaveLength(3);
    const r1 = lastTool(provider.requests[1]!.history)!.results[0]!;
    expect(r1.isError).toBe(false);
    expect(JSON.parse(r1.content)).toMatchObject({ connection: "connected", state: "Idle", machinePosition: { z: -1 } });
    const r2 = lastTool(provider.requests[2]!.history)!.results[0]!;
    expect(r2.isError).toBe(true);
    expect(r2.content).toMatch(/No library file/);
  });

  it("propose_plan: valid plan is proposed and the turn ends", async () => {
    const { copilot, provider, plans, events } = setup([call("propose_plan", upPlan, "I'll raise Z.")]);
    const id = await copilot.send(undefined, "raise z");
    expect(provider.requests).toHaveLength(1); // no follow-up model call
    const plan = plans.list(1)[0]!;
    expect(plan).toMatchObject({ status: "proposed", source: "copilot", conversationId: id });
    const conv = copilot.conversations.get(id)!;
    const res = lastTool(conv.history as StubMsg[])!.results[0]!;
    expect(res.content).toBe(`Plan ${plan.id} shown to Will for approval; you will receive its outcome.`);
    expect(events.at(-1)).toEqual({ kind: "done", conversationId: id, stop: "plan_proposed" });
    expect(events.some((e) => e.kind === "delta" && e.text === "I'll raise Z.")).toBe(true);
    expect(conv.display.map((d) => d.role)).toEqual(["user", "assistant", "plan"]);
  });

  it("blocked plan: reasons go back as an error and the model fixes it", async () => {
    const { copilot, provider, plans } = setup([call("propose_plan", blockedPlan), call("propose_plan", upPlan)]);
    await copilot.send(undefined, "do it");
    expect(provider.requests).toHaveLength(2);
    const err = lastTool(provider.requests[1]!.history)!.results[0]!;
    expect(err.isError).toBe(true);
    expect(err.content).toMatch(/rejected by the safety classifier/);
    expect(err.content).toMatch(/config-set is denylisted/);
    expect(err.content).toMatch(/2 attempts left/);
    expect(plans.list(5).map((p) => p.status)).toEqual(["proposed", "rejected"]);
  });

  it("caps rejections at 3 per turn, then the model has to tell Will", async () => {
    const { copilot, provider } = setup([call("propose_plan", blockedPlan), call("propose_plan", blockedPlan), call("propose_plan", blockedPlan), call("propose_plan", upPlan), say("I can't do that safely.")]);
    await copilot.send(undefined, "do it");
    const third = lastTool(provider.requests[3]!.history)!.results[0]!;
    expect(third.content).toMatch(/last attempt/);
    const fourth = lastTool(provider.requests[4]!.history)!.results[0]!;
    expect(fourth.isError).toBe(true);
    expect(fourth.content).toMatch(/Plan limit reached/);
  });

  it("invalid plan input is rejected before reaching the classifier", async () => {
    const { copilot, provider, plans } = setup([call("propose_plan", { title: "x", summary: "", steps: [] }), say("ok")]);
    await copilot.send(undefined, "go");
    expect(lastTool(provider.requests[1]!.history)!.results[0]!.content).toMatch(/Invalid plan input/);
    expect(plans.list(5)).toHaveLength(0);
  });

  it("feeds the plan outcome back and lets the model report it", async () => {
    const { copilot, provider, plans } = setup([call("propose_plan", probePlan), say("The rod top is at Z-50.000. Set Z zero there?")]);
    const id = await copilot.send(undefined, "measure the rod");
    const plan = plans.list(1)[0]!;
    await plans.approve(plan.id);
    await until(() => plan.status === "paused");
    plans.continue(plan.id); // confirm the probe step
    await until(() => plan.status === "done");
    await until(() => provider.requests.length === 2);
    await copilot.idle(id);
    const outcome = users(provider.requests[1]!.history).at(-1)!;
    expect(outcome.text).toMatch(/^\[Plan outcome\] Plan .* "Measure rod" is done/);
    expect(outcome.text).toMatch(/rodTop/);
    expect(outcome.text).toMatch(/PRB:-1.000,-1.000,-50.000:1/);
    expect(outcome.context).toMatch(/machine_context/);
    const conv = copilot.conversations.get(id)!;
    expect(conv.display.at(-1)).toMatchObject({ role: "assistant", text: "The rod top is at Z-50.000. Set Z zero there?" });
  });

  it("feeds back non-confirm pauses (probe failure) but not confirm pauses", async () => {
    const { copilot, provider, plans, driver } = setup([call("propose_plan", probePlan), say("The probe missed. Check the probe clip.")]);
    driver.probeZ = undefined;
    const id = await copilot.send(undefined, "measure");
    const plan = plans.list(1)[0]!;
    await plans.approve(plan.id);
    await until(() => plan.status === "paused");
    expect(plan.pause?.kind).toBe("confirm");
    await new Promise((r) => setTimeout(r, 30));
    expect(provider.requests).toHaveLength(1);
    plans.continue(plan.id);
    await until(() => provider.requests.length === 2);
    await copilot.idle(id);
    expect(users(provider.requests[1]!.history).at(-1)!.text).toMatch(/paused.*probe_failed|probe_failed/);
  });

  it("persists conversations (native history + display) across restarts", async () => {
    const store = new Store(":memory:");
    cleanups.push(() => store.close());
    const a = setup([call("get_status", {}), say("All good.")], { store });
    const id = await a.copilot.send(undefined, "status please");
    const before = a.copilot.conversations.get(id)!;

    const b = setup([say("Still good.")], { store });
    const reloaded = b.copilot.conversations.get(id)!;
    expect(reloaded.history).toEqual(before.history);
    expect(reloaded.display).toEqual(before.display);
    expect(reloaded.title).toBe("status please");
    await b.copilot.send(id, "and now?");
    // The second process continues the same native history.
    expect(b.provider.requests[0]!.history.slice(0, before.history.length)).toEqual(before.history);
    expect(b.copilot.conversations.list()[0]!.id).toBe(id);
  });

  it("switching provider starts a new conversation", async () => {
    const { copilot, swap } = setup([say("one")]);
    const id = await copilot.send(undefined, "hello");
    const other = new StubProvider([say("two")], "stub:other");
    swap(other);
    const id2 = await copilot.send(id, "hello again");
    expect(id2).not.toBe(id);
    expect(copilot.conversations.get(id2)!.provider).toBe("stub:other");
    expect(copilot.conversations.get(id2)!.display[0]!.text).toMatch(/provider changed/);
  });

  describe("chain mode (plan_and_chain)", () => {
    it("follow-up after a Will-approved plan that finished done runs without approval", async () => {
      const { copilot, provider, plans } = setup([call("propose_plan", upPlan), call("propose_plan", { ...upPlan, title: "Again" }), say("Done twice.")], { mode: "plan_and_chain" });
      const id = await copilot.send(undefined, "raise z twice");
      const first = plans.list(1)[0]!;
      expect(first.status).toBe("proposed"); // the first plan always needs Will
      await plans.approve(first.id);
      await until(() => first.status === "done");
      await until(() => provider.requests.length >= 2);
      const second = await (async () => {
        await until(() => plans.list(5).length === 2);
        return plans.list(1)[0]!;
      })();
      expect(second.title).toBe("Again");
      expect(second.status).not.toBe("proposed");
      await until(() => second.status === "done");
      await until(() => provider.requests.length === 3);
      await copilot.idle(id);
      const tool = lastTool(provider.requests[2]!.history)!;
      expect(tool.results[0]!.content).toMatch(/running \(approved as a follow-up in chain mode\)/);
    });

    it("no inheritance when the previous plan failed", async () => {
      const { copilot, provider, plans, driver } = setup([call("propose_plan", probePlan), call("propose_plan", upPlan)], { mode: "plan_and_chain" });
      driver.probeZ = undefined;
      const id = await copilot.send(undefined, "measure");
      const first = plans.list(1)[0]!;
      await plans.approve(first.id);
      await until(() => first.status === "paused");
      plans.continue(first.id);
      await until(() => first.pause?.kind === "probe_failed");
      await until(() => provider.requests.length === 2);
      await copilot.idle(id);
      expect(plans.list(1)[0]!.status).toBe("proposed");
    });

    it("no inheritance outside chain mode", async () => {
      const { copilot, provider, plans } = setup([call("propose_plan", upPlan), call("propose_plan", upPlan)], { mode: "plan_with_checkpoints" });
      const id = await copilot.send(undefined, "raise");
      const first = plans.list(1)[0]!;
      await plans.approve(first.id);
      await until(() => first.status === "done");
      await until(() => provider.requests.length === 2);
      await copilot.idle(id);
      expect(plans.list(1)[0]!.status).toBe("proposed");
    });
  });

  it("cancel aborts the in-flight reply", async () => {
    const { copilot, provider, events } = setup([]);
    provider.turn = (req) => new Promise((_res, rej) => req.signal?.addEventListener("abort", () => rej(new Error("aborted"))));
    const p = copilot.send(undefined, "long question");
    await until(() => events.some((e) => e.kind === "started"));
    const started = events.find((e) => e.kind === "started")!;
    copilot.cancel(started.conversationId);
    await p;
    expect(events.at(-1)).toEqual({ kind: "done", conversationId: started.conversationId, stop: "cancelled" });
  });
});

export type { Rig };
