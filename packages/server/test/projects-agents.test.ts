import { afterEach, describe, expect, it } from "vitest";
import Fastify from "fastify";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { ClientMessage, PlanInput, ServerMessage } from "@spindlemate/protocol";
import { Copilot, loadSystemPrompt } from "../src/copilot/copilot.js";
import { registerMcp } from "../src/mcp/server.js";
import { createMcpToken } from "../src/mcp/tokens.js";
import { AiLockService } from "../src/projects/aiLock.js";
import { createDemoPart } from "../src/projects/demo.js";
import { registerProjects } from "../src/projects/register.js";
import { copilotAgentHooks, copilotProjectTools, mcpHolder, mcpProjectTools, ProjectViews } from "../src/projects/tools.js";
import { call, rig, say, StubProvider, until, type StubTool, type StubUser } from "./support/scripted.js";
import { FakeJobs, projectsRig } from "./support/projects.js";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const upPlan: PlanInput = { title: "Retract", summary: "Raise Z", steps: [{ description: "Retract to clearance", gcode: ["G53 G0 Z-1"] }] };

describe("AiLockService", () => {
  it("one holder; others refused; idle expiry; busy holders keep it; UI take/release", () => {
    let now = 1_000_000;
    let busy = false;
    const lock = new AiLockService({ idleTimeoutMs: 60_000, now: () => now, busy: () => busy, checkMs: 1_000_000 });
    cleanups.push(() => lock.close());
    const events: unknown[] = [];
    lock.on("lock", (l) => events.push(l.holder?.kind));
    const part = { kind: "part_agent" as const, partId: "menorah-insert", name: "Menorah insert" };
    const mcp = { kind: "mcp" as const, tokenId: "t1", name: "design agent" };
    expect(lock.acquire(part).ok).toBe(true);
    expect(lock.acquire(part).ok).toBe(true); // same holder keeps it
    const refused = lock.acquire(mcp);
    expect(refused.ok).toBe(false);
    expect(!refused.ok && refused.message).toMatch(/held by the Menorah insert part agent/);
    expect(lock.acquire({ kind: "part_agent", partId: "other", name: "Other" }).ok).toBe(false);
    now += 59_000;
    expect(lock.acquire(mcp).ok).toBe(false);
    busy = true;
    now += 120_000;
    lock.expire();
    expect(lock.state.holder?.kind).toBe("part_agent"); // its plan is still running
    busy = false;
    now += 61_000;
    expect(lock.acquire(mcp).ok).toBe(true); // expired, MCP gets it
    lock.take({ kind: "controller_agent" }, "ui");
    expect(lock.state.holder).toEqual({ kind: "controller_agent" });
    lock.release("ui");
    expect(lock.state.holder).toBeUndefined();
    expect(events).toEqual(["part_agent", undefined, "mcp", "controller_agent", undefined]);
  });
});

async function setup(script: ConstructorParameters<typeof StubProvider>[0] = []) {
  const r = rig();
  cleanups.push(r.cleanup);
  const jobs = new FakeJobs(r.library);
  const pr = projectsRig({ store: r.store, plans: r.plans, jobs, library: r.library, machine: { connection: "connected", lastStatus: r.driver.lastStatus, homed: true } });
  cleanups.push(pr.cleanup);
  const p = pr.projects;
  const views = new ProjectViews(p, async (w) => pr.wcs[w]);
  const provider = new StubProvider(script);
  const copilot = new Copilot({
    store: r.store,
    plans: r.plans,
    tools: r.toolDeps,
    provider: () => provider,
    approvalMode: r.approvalMode,
    systemPrompt: "SYSTEM",
    agent: copilotAgentHooks(p, views),
    extraTools: copilotProjectTools(p, views),
  });
  const demo = await createDemoPart(p.parts);
  return { ...r, ...pr, p, views, provider, copilot, demo, jobs };
}

describe("per-part agents + copilot context", () => {
  it("the open part's agent gets the brief, the run context and part tools; facts get committed", async () => {
    const s = await setup([
      call("get_part_context", {}),
      call("record_fact", { text: "Bars come out tilted 0.6-0.75 deg after setup 1", tags: ["fixture:vise"] }),
      say("Noted."),
    ]);
    s.p.agents.open(s.demo.id);
    const run = s.p.runs.createRun({ processId: `${s.demo.id}:main`, quantity: 9, order: "piece_major", name: undefined });
    await s.p.runs.startRun(run.id);
    const convId = await s.copilot.send(undefined, "What should I watch on this part?");
    await s.copilot.idle(convId);
    expect(s.p.agents.partOf(convId)).toBe(s.demo.id);
    const req0 = s.provider.requests[0]!;
    expect(req0.system).toMatch(/^SYSTEM\n\n# Open part: Menorah insert \(menorah-insert\)/);
    expect(req0.system).toMatch(/Stem Ø \(finish\) \| 20.00/);
    expect(req0.tools).toEqual(expect.arrayContaining(["get_part_context", "get_run_status", "get_traveler", "record_fact", "propose_adjustment", "run_next_op", "propose_plan"]));
    const ctx = (req0.history[0] as StubUser).context!;
    expect(ctx).toMatch(/<part_context>/);
    expect(ctx).toMatch(/"cursor":\{"piece":1,"opId":"op10"/);
    expect(ctx).toMatch(/setup: .*"wcs":"G54"/);
    const tool1 = (s.provider.requests[1]!.history.at(-1) as StubTool).results[0]!;
    expect(tool1.isError).toBe(false);
    expect(JSON.parse(tool1.content).process.ops).toHaveLength(8);
    expect(s.p.parts.facts(s.demo.id).at(-1)).toMatchObject({ text: "Bars come out tilted 0.6-0.75 deg after setup 1", source: "copilot", tags: ["fixture:vise"] });

    // Switching parts: a new agent (conversation) for the other part; back again resumes the first.
    const other = await s.p.parts.create("Bracket");
    s.p.agents.open(other.id);
    s.provider.script.push(say("Hi bracket"));
    const conv2 = await s.copilot.send(undefined, "hello");
    await s.copilot.idle(conv2);
    expect(conv2).not.toBe(convId);
    expect(s.p.agents.partOf(conv2)).toBe(other.id);
    s.p.agents.open(s.demo.id);
    s.provider.script.push(say("Back"));
    expect(await s.copilot.send(undefined, "back")).toBe(convId);
    s.p.agents.open(undefined);
    expect(s.p.agents.current()).toBeUndefined();
  });

  it("editing the brief mid-conversation leaves the system prompt alone; the next turn carries the new text once", async () => {
    const s = await setup([call("get_status", {}), say("One"), say("Two"), say("Three")]);
    s.p.agents.open(s.demo.id);
    // the copilot (or Will) edits decisions.md while a turn is running
    const dir = s.p.parts.path(s.demo.id);
    const edit = (text: string) => writeFileSync(join(dir, "decisions.md"), text);
    s.copilot.on("copilot", (e) => {
      if (e.kind === "toolCall") edit("Cut the outline last.");
    });
    const id = await s.copilot.send(undefined, "first");
    await s.copilot.send(id, "second");
    await s.copilot.send(id, "third");
    expect(s.provider.requests).toHaveLength(4);
    expect(new Set(s.provider.requests.map((r) => r.system)).size).toBe(1);
    expect(s.provider.requests[0]!.system).not.toMatch(/Cut the outline last/);
    const ctx = (n: number) => (s.provider.requests[n]!.history.at(-1) as StubUser).context!;
    expect(ctx(2)).toMatch(/<part_brief>[^]*Cut the outline last\.[^]*<\/part_brief>/);
    expect(ctx(3)).not.toMatch(/<part_brief>/);

    // a restarted server sends the same prompt, and only news
    const again = new StubProvider([say("Four"), say("Five")]);
    const restarted = new Copilot({ store: s.store, plans: s.plans, tools: s.toolDeps, provider: () => again, approvalMode: s.approvalMode, systemPrompt: "SYSTEM", agent: copilotAgentHooks(s.p, s.views) });
    await restarted.send(id, "fourth");
    expect(again.requests[0]!.system).toBe(s.provider.requests[0]!.system);
    expect((again.requests[0]!.history.at(-1) as StubUser).context).not.toMatch(/<part_brief>/);
    edit("Cut the outline first.");
    await restarted.send(id, "fifth");
    expect(again.requests[1]!.system).toBe(s.provider.requests[0]!.system);
    expect((again.requests[1]!.history.at(-1) as StubUser).context).toMatch(/Cut the outline first/);

    // a summary may lose the new text while the prompt keeps the old one, so it is sent again
    again.script.push(() => ({ text: "Six", compacted: true }), say("Seven"));
    await restarted.send(id, "sixth");
    await restarted.send(id, "seventh");
    expect((again.requests[2]!.history.at(-1) as StubUser).context).not.toMatch(/<part_brief>/);
    expect((again.requests[3]!.history.at(-1) as StubUser).context).toMatch(/Cut the outline first/);
  });

  it("propose_plan needs the AI lock: refused while an MCP client holds it", async () => {
    const s = await setup([call("propose_plan", upPlan), say("The design agent holds the machine.")]);
    s.p.agents.open(s.demo.id);
    expect(s.p.lock.acquire(mcpHolder({ id: "tok", name: "design agent", hash: "", createdAt: 0 })).ok).toBe(true);
    const conv = await s.copilot.send(undefined, "retract");
    await s.copilot.idle(conv);
    const res = (s.provider.requests[1]!.history.at(-1) as StubTool).results[0]!;
    expect(res.isError).toBe(true);
    expect(res.content).toMatch(/held by MCP client "design agent"/);
    expect(s.plans.list(5)).toHaveLength(0);
    s.p.lock.release("ui");
    s.provider.script.push(call("propose_plan", upPlan));
    await s.copilot.send(conv, "try again");
    await s.copilot.idle(conv);
    expect(s.plans.list(5)).toHaveLength(1);
    expect(s.p.lock.state.holder).toEqual({ kind: "part_agent", partId: s.demo.id, name: "Menorah insert" });
    // A part switch makes the old part agent non-live: it gives up the lock.
    s.p.agents.open(undefined);
    expect(s.p.lock.state.holder).toBeUndefined();
  });

  it("run_next_op never starts a cut; propose_adjustment creates a request", async () => {
    const s = await setup([
      call("run_next_op", {}),
      say("Asked Will to start the cut."),
      call("propose_adjustment", { changes: [{ target: "wcs.Z", delta: -0.065, label: "T2 bias" }], reason: "T2 finished 0.13 under" }),
      say("Proposed."),
    ]);
    s.p.agents.open(s.demo.id);
    const notes: string[] = [];
    s.p.runs.on("notify", (_l, title) => notes.push(title));
    const run = s.p.runs.createRun({ processId: `${s.demo.id}:main`, quantity: 2, order: "piece_major", name: undefined });
    await s.p.runs.startRun(run.id);
    const conv = await s.copilot.send(undefined, "next");
    await s.copilot.idle(conv);
    const r1 = JSON.parse((s.provider.requests[1]!.history.at(-1) as StubTool).results[0]!.content);
    expect(r1.note).toMatch(/only started by Will/);
    expect(notes).toContain("Ready to start Op 10: Cut setup 1: dish + hole");
    expect(s.p.runs.get(run.id)!.pieces[0]!.ops[0]!.status).not.toBe("running");
    await s.copilot.send(conv, "bias");
    await s.copilot.idle(conv);
    expect(s.p.runs.requests().find((x) => x.kind === "approve_adjust")).toMatchObject({ opId: "op10", diff: [{ target: "G54.Z", before: -40, after: -40.065 }] });
  });
});

describe("MCP project tools", () => {
  it("part_list, part_note, run_status, traveler_get, measure_record; submit_plan obeys the lock", async () => {
    const s = await setup();
    const { token, record } = createMcpToken("design agent");
    const app = Fastify();
    const views = s.views;
    registerMcp(app, { tools: s.toolDeps, plans: s.plans, tokens: () => [record], aiLock: (who) => s.p.lock.require(mcpHolder(who)), extraTools: mcpProjectTools(s.p, views) });
    await app.listen({ host: "127.0.0.1", port: 0 });
    cleanups.push(() => app.close());
    const addr = app.server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const client = new Client({ name: "t", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
    cleanups.push(() => client.close());
    const text = (r: unknown) => JSON.parse((r as { content: { text: string }[] }).content[0]!.text) as unknown;
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(["part_list", "part_get_context", "part_sync", "part_note", "run_status", "traveler_get", "measure_record", "submit_plan"]));

    expect((text(await client.callTool({ name: "part_list", arguments: {} })) as { id: string }[]).map((x) => x.id)).toEqual(["menorah-insert"]);
    await client.callTool({ name: "part_note", arguments: { partId: "menorah-insert", text: "Re-posted the finish with 0.05 stock", tags: ["file:finish"] } });
    expect(s.p.parts.facts("menorah-insert").at(-1)).toMatchObject({ source: "mcp", text: "Re-posted the finish with 0.05 stock" });
    const sync = await client.callTool({ name: "part_sync", arguments: { partId: "menorah-insert" } });
    expect(sync.isError).toBe(true); // local part: nothing to fetch from

    // A run at a measure op: record from MCP.
    const proc = s.p.processes.latest("menorah-insert:main")!;
    const run = s.p.runs.createRun({ processId: proc.id, quantity: 1, order: "piece_major", name: undefined });
    await s.p.runs.startRun(run.id);
    for (const op of ["op10", "op20", "op30", "op40", "op50"]) {
      const c = s.p.runs.get(run.id)!.cursor!;
      if (op === "op20") await s.p.runs.checklistDone(run.id, 1, "op20");
      else await s.p.runs.override(run.id, c.piece, c.opId, "test");
    }
    const st = text(await client.callTool({ name: "run_status", arguments: {} })) as { cursor: { opId: string }; requests: { kind: string }[] };
    expect(st.cursor.opId).toBe("op60");
    expect(st.requests[0]!.kind).toBe("measure");
    const m = text(await client.callTool({ name: "measure_record", arguments: { runId: run.id, piece: 1, opId: "op60", values: { stem_d: 20.63 } } })) as { status: string };
    expect(m.status).toBe("passed");
    const trav = text(await client.callTool({ name: "traveler_get", arguments: { runId: run.id, piece: 1 } })) as { ops: { opId: string; status: string; values: Record<string, number> }[] };
    expect(trav.ops.find((o) => o.opId === "op60")).toMatchObject({ status: "passed", values: { stem_d: 20.63 } });

    // Lock: the controller agent holds it, MCP submit_plan is refused; free, MCP gets it.
    s.p.lock.take({ kind: "controller_agent" }, "ui");
    const refused = await client.callTool({ name: "submit_plan", arguments: upPlan as unknown as Record<string, unknown> });
    expect(refused.isError).toBe(true);
    expect((refused.content as { text: string }[])[0]!.text).toMatch(/held by the controller agent/);
    s.p.lock.release("ui");
    const ok = text(await client.callTool({ name: "submit_plan", arguments: upPlan as unknown as Record<string, unknown> })) as { status: string };
    expect(ok.status).toBe("proposed");
    expect(s.p.lock.state.holder).toMatchObject({ kind: "mcp", name: "design agent" });
  });
});

describe("registerProjects (WS)", () => {
  it("onConnect sends parts, openPart, runs, humanRequests, aiLock; handles project messages", async () => {
    const s = await setup();
    const app = Fastify();
    const sent: ServerMessage[] = [];
    const ext = registerProjects(app, s.p, { broadcast: (m) => sent.push(m), library: () => s.library.list() });
    cleanups.push(() => app.close());
    const first: ServerMessage[] = [];
    ext.onConnect!((m) => first.push(m));
    await until(() => first.some((m) => m.type === "aiLock"));
    expect(first.map((m) => m.type)).toEqual(["parts", "openPart", "runs", "humanRequests", "aiLock"]);
    const replies: ServerMessage[] = [];
    const h = (m: ClientMessage) => ext.handle(m, (r) => replies.push(r));
    for (const m of [{ type: "offsetUndo", changeId: "x" }, { type: "explainReadout", axis: "z" }, { type: "probeCheck" }, { type: "probeRegister", probe: "3d" }] as ClientMessage[]) expect(await h(m)).toBe(false);
    expect(await h({ type: "partOpen", partId: "menorah-insert" })).toBe(true);
    await until(() => sent.some((m) => m.type === "process"));
    expect(sent.map((m) => m.type)).toEqual(expect.arrayContaining(["openPart", "part", "process"]));
    await h({ type: "runCreate", processId: "menorah-insert:main", quantity: 2, order: "piece_major", name: "WS run" });
    const run = replies.find((m) => m.type === "run");
    if (run?.type !== "run") throw new Error("no run reply");
    await h({ type: "runStart", runId: run.run.id });
    await until(() => sent.some((m) => m.type === "humanRequests" && m.requests.length > 0));
    await h({ type: "aiLockTake", holder: "part_agent" });
    expect(sent.filter((m) => m.type === "aiLock").at(-1)).toMatchObject({ lock: { holder: { kind: "part_agent", partId: "menorah-insert" } } });
    await h({ type: "aiLockRelease" });
    expect(s.p.lock.state.holder).toBeUndefined();
    await h({ type: "partFact", partId: "menorah-insert", text: "from the UI", tags: [] });
    await until(() => sent.some((m) => m.type === "parts"));
    // out of order needs Will's acknowledgement of the warnings
    await expect(h({ type: "opStart", runId: run.run.id, piece: 2, opId: "op10" })).rejects.toThrow(/^Check first: It isn't the run's next step \(that's piece 1/);
  });

  it("the default system prompt is v2 and explains parts, runs and the lock", () => {
    const p = loadSystemPrompt();
    expect(p).toMatch(/Makera Z1/);
    expect(p).toMatch(/# Parts, processes and runs/);
    expect(p).toMatch(/# The AI lock/);
    expect(p).toMatch(/align/);
  });
});
