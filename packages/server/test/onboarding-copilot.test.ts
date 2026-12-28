import { afterEach, describe, expect, it } from "vitest";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AdjustOp, ClientMessage, ProcessDraft, ServerMessage } from "@spindlemate/protocol";
import type { FastifyInstance } from "fastify";
import { analyzeGcode } from "../src/analyze.js";
import { Copilot } from "../src/copilot/copilot.js";
import { Library } from "../src/library.js";
import { AiLockService } from "../src/projects/aiLock.js";
import { git } from "../src/projects/git.js";
import { PartStore } from "../src/projects/parts.js";
import { ProcessVersions } from "../src/projects/process.js";
import { Store } from "../src/store.js";
import { copilotDraftTools, openDraftContext, patchDraft, withDraftContext, type DraftDesk } from "../src/onboarding/copilot.js";
import { createOnboarding } from "../src/onboarding/plugin.js";
import { DraftService } from "../src/onboarding/service.js";
import { addM4Files, at, FIXTURES, m4Journal } from "./fixtures/m4-session.js";
import { call, rig as copilotRig, say, StubProvider, type StubMsg, type StubTool, type StubUser } from "./support/scripted.js";
import { FakeJobs, projectsRig } from "./support/projects.js";
import { Settings } from "../src/settings.js";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const tmp = (p: string) => {
  const d = mkdtempSync(join(tmpdir(), p));
  cleanups.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
};

/** A DraftService with the M4 session in its journal and the bracket repo importable. */
async function drafts(store: Store) {
  const processes = new ProcessVersions(store.db);
  const parts = new PartStore({ dir: tmp("mc-parts-"), processes });
  const library = new Library(store.db, tmp("mc-lib-"), analyzeGcode);
  const files = addM4Files(library);
  const ins = store.db.prepare("INSERT INTO events (ts, source, type, payload) VALUES (?, ?, ?, ?)");
  for (const e of m4Journal(files).rows) ins.run(e.ts, e.source, e.type, JSON.stringify(e.payload));
  const service = new DraftService({ parts, processes, library, store, now: () => at(11, 40) });
  const src = join(tmp("mc-src-"), "repo-bracket");
  cpSync(join(FIXTURES, "repo-bracket"), src, { recursive: true });
  await git(src, ["init", "-q", "-b", "main"]);
  await git(src, ["add", "-A"]);
  await git(src, ["commit", "-q", "-m", "CAM output"]);
  return { service, parts, src };
}

function desk(service: DraftService, shown: () => string | undefined) {
  const published: ProcessDraft[] = [];
  const d: DraftDesk = { drafts: service, shown, publish: (x) => published.push(x) };
  return { desk: d, published };
}

function copilotWith(script: ConstructorParameters<typeof StubProvider>[0], d: DraftDesk, beforePropose: () => string | undefined = () => undefined) {
  const r = copilotRig();
  cleanups.push(r.cleanup);
  const provider = new StubProvider(script);
  const copilot = new Copilot({
    store: r.store,
    plans: r.plans,
    tools: r.toolDeps,
    provider: () => provider,
    approvalMode: r.approvalMode,
    systemPrompt: "SYSTEM",
    agent: withDraftContext({ current: () => undefined, created: () => undefined, system: () => undefined, context: async () => "<part_context>none</part_context>", beforePropose }, d),
    extraTools: copilotDraftTools(d),
  });
  return { copilot, provider, store: r.store };
}

const users = (h: StubMsg[]) => h.filter((m): m is StubUser => m.role === "user");
const lastTool = (h: StubMsg[]) => [...h].reverse().find((m): m is StubTool => m.role === "tool");

describe("patchDraft", () => {
  it("renames, changes fields, removes, adds and reorders steps; ids and kinds can't change", async () => {
    const store = new Store(":memory:");
    cleanups.push(() => store.close());
    const { service } = await drafts(store);
    const d = service.fromSession(undefined, undefined);
    const titles = (x: ProcessDraft) => x.ops.map((o) => o.op.id);

    const renamed = patchDraft(d, { steps: [{ id: "op40", set: { title: "Flip onto the parallels" }, guess: false }] });
    const flip = renamed.ops.find((o) => o.op.id === "op40")!;
    expect(flip.op.title).toBe("Flip onto the parallels");
    expect(flip.guess).toBe(false);
    expect(flip.source.at(-1)?.kind).toBe("copilot");
    expect(d.ops.find((o) => o.op.id === "op40")!.op.title).toBe("Flip the part"); // the input isn't touched

    const removed = patchDraft(d, { steps: [{ id: "op70", remove: true }] });
    expect(titles(removed)).not.toContain("op70");

    const added = patchDraft(d, {
      add: [{ after: "op30", op: { id: "op35", label: "Op 35", kind: "manual", title: "Blow off the chips", setupId: "setup1", requires: [], passIf: [], notes: undefined, checklist: ["Blow off the chips"] } }],
    });
    expect(titles(added).slice(0, 4)).toEqual(["op10", "op20", "op30", "op35"]);
    expect(added.ops[3]!.source.map((s) => s.kind)).toEqual(["copilot"]);

    const order = [...titles(d)].reverse();
    expect(titles(patchDraft(d, { order }))).toEqual(order);
    expect(() => patchDraft(d, { order: ["op10"] })).toThrow(/order must list every step id once/);
    expect(() => patchDraft(d, { steps: [{ id: "op999", set: { title: "x" } }] })).toThrow(/There is no step op999/);
    expect(() => patchDraft(d, { steps: [{ id: "op30", set: { kind: "manual" } }] })).toThrow(/kind can't change/);
    expect(() => patchDraft(d, { steps: [{ id: "op30", set: { id: "op31" } }] })).toThrow(/id can't change/);
    expect(patchDraft(d, { setups: [{ id: "setup2", name: "Flipped" }] }).setups.find((s) => s.id === "setup2")?.name).toBe("Flipped");
    expect(() => patchDraft(d, { setups: [{ id: "setup9", name: "x" }] })).toThrow(/There is no setup setup9/);
  });
});

describe("copilot draft tools", () => {
  it("the open draft is in each turn's context, and only while a sheet shows it", async () => {
    const store = new Store(":memory:");
    cleanups.push(() => store.close());
    const { service } = await drafts(store);
    const d = service.fromSession(undefined, undefined);
    let shown: string | undefined = d.id;
    const { desk: dk } = desk(service, () => shown);
    const ctx = openDraftContext(dk)!;
    expect(ctx).toMatch(/^<open_draft>\nWill has the draft sheet open: "Bracket" \(id draft-[0-9a-f]+\), a new Part from the session, 09:58 to 11:03\. 8 steps in 2 setups\./);
    expect(ctx).toContain('q-offset-s9 "At 10:58 you lowered Z by 0.15 mm by hand. Where did 0.15 come from?"');
    expect(ctx).toContain('4 "Flip the part"');
    expect(ctx).toContain("Left out: 12 jog moves, a $# read.");

    const { copilot, provider } = copilotWith([say("Got it"), say("And now")], dk);
    const conv = await copilot.send(undefined, "What did you draft?");
    expect(users(provider.requests[0]!.history)[0]!.context).toMatch(/<part_context>none<\/part_context>\n<open_draft>/);
    shown = undefined;
    await copilot.send(conv, "Thanks");
    const second = users(provider.requests[1]!.history).at(-1)!.context!;
    expect(second).toContain("<part_context>none</part_context>");
    expect(second).not.toContain("<open_draft>");
  });

  it("draft_get reads the open draft; draft_update changes it in plain words and broadcasts it", async () => {
    const store = new Store(":memory:");
    cleanups.push(() => store.close());
    const { service, parts, src } = await drafts(store);
    const part = await parts.import(src, undefined);
    const d = service.fromPart(part.id);
    const { desk: dk, published } = desk(service, () => d.id);
    const adjust = d.ops.find((o) => o.op.kind === "adjust")!.op as AdjustOp;
    const gate = { label: "only if more than 0.02 over", expr: "op70.thickness - 6 > 0.02" };
    const { copilot, provider } = copilotWith(
      [
        call("draft_get", {}),
        call("draft_update", { steps: [{ id: adjust.id, set: { passIf: [gate], notes: "Skips when the thickness is within 6.00 + 0.02." } }] }),
        say("Done: step 8 now skips when the thickness is within 6.00 + 0.02."),
      ],
      dk,
    );
    await copilot.send(undefined, "Step 8 should only happen if it's more than 0.02 over");
    // draft_get: the whole draft, steps in full
    const got = JSON.parse(lastTool(provider.requests[1]!.history)!.results[0]!.content) as { id: string; steps: { n: number; op: { id: string } }[]; found: { readme: { heading: string } } };
    expect(got.id).toBe(d.id);
    expect(got.steps).toHaveLength(10);
    expect(got.steps[7]!.op.id).toBe(adjust.id);
    expect(got.found.readme.heading).toBe("Making one");
    // draft_update: applied, broadcast, cited as the copilot's
    const res = lastTool(provider.requests[2]!.history)!.results[0]!;
    expect(res.isError).toBe(false);
    expect(published).toHaveLength(1);
    const after = service.get(d.id)!;
    const op = after.ops.find((o) => o.op.id === adjust.id)!;
    expect(op.op.passIf).toEqual([gate]);
    expect(op.source.at(-1)?.kind).toBe("copilot");
    expect(published[0]!.ops.find((o) => o.op.id === adjust.id)!.op.passIf).toEqual([gate]);
  });

  it("refuses a change that would stop the draft saving, and says why", async () => {
    const store = new Store(":memory:");
    cleanups.push(() => store.close());
    const { service } = await drafts(store);
    const d = service.fromSession(undefined, undefined);
    const { desk: dk, published } = desk(service, () => d.id);
    const { copilot, provider } = copilotWith(
      [call("draft_update", { steps: [{ id: "op30", set: { requires: [{ kind: "op_passed", op: "op999" }] } }] }), call("draft_update", { draft: { name: "Half a draft" } }), say("That didn't work.")],
      dk,
    );
    await copilot.send(undefined, "Make step 3 wait for step 999");
    const res = lastTool(provider.requests[1]!.history)!.results[0]!;
    expect(res.isError).toBe(true);
    expect(res.content).toMatch(/^Not changed: that would stop the draft saving\. .*op999/);
    const half = lastTool(provider.requests[2]!.history)!.results[0]!;
    expect(half.isError).toBe(true);
    expect(half.content).toMatch(/^Not changed: that isn't a whole draft\./);
    expect(published).toHaveLength(0);
    expect(service.get(d.id)!.ops.find((o) => o.op.id === "op30")!.op.requires).toEqual(d.ops.find((o) => o.op.id === "op30")!.op.requires);
  });

  it("draft_answer answers a question; a new span re-drafts; no open draft is a plain error", async () => {
    const store = new Store(":memory:");
    cleanups.push(() => store.close());
    const { service } = await drafts(store);
    const d = service.fromSession(undefined, undefined);
    let shown: string | undefined = d.id;
    const { desk: dk, published } = desk(service, () => shown);
    const { copilot, provider } = copilotWith(
      [
        call("draft_answer", { questionId: "q-offset-s9", optionId: "once" }),
        call("draft_update", { selection: { from: at(10, 40), to: at(11, 3) } }),
        say("Done."),
        call("draft_get", {}),
        say("No draft."),
      ],
      dk,
    );
    const conv = await copilot.send(undefined, "The 0.15 was only that once, and start at the flip");
    expect(lastTool(provider.requests[1]!.history)!.results[0]!.isError).toBe(false);
    expect(published[0]!.questions.find((q) => q.id === "q-offset-s9")?.answer).toBe("once");
    expect(lastTool(provider.requests[2]!.history)!.results[0]!.isError).toBe(false);
    expect(service.get(d.id)!.ops.map((o) => o.op.title)[1]).toBe("Z probe, top");
    shown = undefined;
    await copilot.send(conv, "And now?");
    const res = lastTool(provider.requests[4]!.history)!.results[0]!;
    expect(res.isError).toBe(true);
    expect(res.content).toMatch(/^No draft is open/);
  });

  it("works while another AI holds the hardware lock (drafts never move the machine)", async () => {
    const store = new Store(":memory:");
    cleanups.push(() => store.close());
    const { service } = await drafts(store);
    const d = service.fromSession(undefined, undefined);
    const lock = new AiLockService();
    cleanups.push(() => lock.close());
    expect(lock.acquire({ kind: "mcp", tokenId: "t1", name: "other agent" }).ok).toBe(true);
    const { desk: dk } = desk(service, () => d.id);
    const holder = { kind: "controller_agent" } as const;
    const { copilot, provider } = copilotWith([call("draft_update", { name: "Bracket B" }), say("Renamed.")], dk, () => lock.require(holder));
    await copilot.send(undefined, "Call it Bracket B");
    expect(lastTool(provider.requests[1]!.history)!.results[0]!.isError).toBe(false);
    expect(service.get(d.id)!.name).toBe("Bracket B");
    expect(lock.state.holder).toMatchObject({ kind: "mcp", tokenId: "t1" });
  });
});

describe("onboarding plugin: draftShown and the empty session", () => {
  it("remembers the shown draft until it's discarded; an empty session says so with a reason", async () => {
    const store = new Store(":memory:");
    cleanups.push(() => store.close());
    const c = copilotRig({ store });
    cleanups.push(c.cleanup);
    const pr = projectsRig({ store, plans: c.plans, jobs: new FakeJobs(c.library), library: c.library, machine: c.driver as never });
    cleanups.push(pr.cleanup);
    const onb = createOnboarding({ store, settings: new Settings(store.db), library: c.library, jobs: new FakeJobs(c.library), projects: pr.projects, pollMs: 60_000 });
    cleanups.push(() => onb.close());
    const broadcasts: ServerMessage[] = [];
    const ext = await onb.plugin({ addHook: () => undefined } as unknown as FastifyInstance, {
      broadcast: (m: ServerMessage) => void broadcasts.push(m),
      observe: () => undefined,
      dispatch: async () => [],
      present: () => false,
    });
    if (!ext) throw new Error("no extension");
    const replies: ServerMessage[] = [];
    const send = (m: ClientMessage) => ext.handle(m, (r) => replies.push(r));

    // nothing in the journal yet
    await send({ type: "draftFromSession", from: undefined, to: undefined });
    expect(replies.at(-1)).toMatchObject({ type: "draftError", draftId: undefined, reason: "empty_session" });

    const files = addM4Files(c.library);
    const ins = store.db.prepare("INSERT INTO events (ts, source, type, payload) VALUES (?, ?, ?, ?)");
    for (const e of m4Journal(files).rows) ins.run(e.ts, e.source, e.type, JSON.stringify(e.payload));
    await send({ type: "draftFromSession", from: at(9, 58), to: at(11, 3) });
    const d = (replies.at(-1) as Extract<ServerMessage, { type: "draft" }>).draft;
    expect(onb.shown()).toBeUndefined();
    await send({ type: "draftShown", draftId: d.id });
    expect(onb.shown()).toBe(d.id);
    onb.publish(d);
    expect(broadcasts.at(-1)).toMatchObject({ type: "draft", draft: { id: d.id } });

    // a save the suggested answers can't finish: the draft as it is now (blanks to fill), then why
    const n = replies.length;
    await send({ type: "draftSave", draftId: d.id });
    const [now, why] = replies.slice(n) as [Extract<ServerMessage, { type: "draft" }>, Extract<ServerMessage, { type: "draftError" }>];
    expect(now.type).toBe("draft");
    expect(now.draft.questions.find((q) => q.id === "q-offset-s9")?.answer).toBe("measured");
    expect(now.draft.ops.some((o) => o.op.kind === "measure")).toBe(true);
    expect(why).toMatchObject({ type: "draftError", draftId: d.id, reason: undefined });
    expect(why.message).toMatch(/say what you measure and what it should be/);

    await send({ type: "draftDiscard", draftId: d.id });
    expect(onb.shown()).toBeUndefined();
  });
});
