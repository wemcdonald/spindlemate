import Database from "better-sqlite3";
import Fastify from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import type { ClientMessage, HumanRequest, JobState, MachineStatus, Plan, ServerMessage } from "@spindlemate/protocol";
import { Auth } from "../src/auth.js";
import type { ApnsRequest, ApnsResponse } from "../src/push/apns.js";
import { GONE_MS, LOST_MS, READABLE } from "../src/push/attention.js";
import { registerPush } from "../src/push/plugin.js";
import { DONE_MS, LIVE_EVERY_MS, PRESENT_MS, PushService, REMIND_MS, SETTLE_MS } from "../src/push/service.js";
import { Settings } from "../src/settings.js";

const TOKEN = "ab".repeat(32);
const TOPIC = "com.example.spindlemate";

const status = (o: Partial<MachineStatus> = {}): ServerMessage => ({ type: "status", status: { state: "Idle", ...o } as MachineStatus });
const connection = (c: "connected" | "disconnected"): ServerMessage => ({ type: "connection", connection: c }) as ServerMessage;
const job = (o: Partial<JobState>): ServerMessage => ({ type: "job", job: { phase: "running", path: "/sd/gcodes/bracket.nc", startedAt: 1, ...o } as JobState });
const plan = (o: Partial<Plan>): ServerMessage => ({ type: "plan", plan: { id: "p1", title: "Face the stock", status: "proposed", steps: [{}, {}], updatedAt: 1, ...o } as Plan });
const confirm = (prompt: string): ServerMessage => plan({ status: "paused", pause: { kind: "confirm", step: 0, prompt } as Plan["pause"] });

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

function rig(o: { db?: Database.Database; saved?: { v: unknown }; respond?: (q: ApnsRequest) => ApnsResponse } = {}) {
  const t = { now: 1_000_000, present: false };
  const sent: ApnsRequest[] = [];
  const saved = o.saved ?? { v: undefined as unknown };
  const db = o.db ?? new Database(":memory:");
  const push = new PushService({
    db,
    sender: {
      send: async (q) => {
        sent.push(q);
        return o.respond?.(q) ?? { status: 200, apnsId: "x", reason: null };
      },
      close: async () => undefined,
    },
    present: () => t.present,
    log: () => undefined,
    memory: { load: () => (saved.v === undefined ? undefined : JSON.parse(JSON.stringify(saved.v))), save: (v) => void (saved.v = v) },
    now: () => t.now,
  });
  push.observe(connection("connected"));
  push.observe(status());
  /** Let `ms` pass, ticking once a second like the real timer. */
  const pass = (ms: number) => {
    for (let left = ms; left > 0; left -= 1000) {
      t.now += Math.min(1000, left);
      push.tick();
    }
  };
  const alerts = () => sent.filter((q) => q.pushType === "alert").map((q) => (q.payload as { aps: { alert: { title: string; body: string }; category: string; "interruption-level": string }; sm: { key: string } }));
  const phone = () => push.register({ name: "Phone", token: TOKEN, env: "sandbox", topic: TOPIC });
  return { t, sent, push, pass, alerts, phone, saved, db };
}

describe("push: what gets sent", () => {
  it("tells the phone about a tool change once, reminds it twice, then takes it back", () => {
    const r = rig();
    r.phone();
    r.push.observe(job({ phase: "toolchange" }));
    r.push.observe(status({ state: "Tool", tool: { extra: [3] } as never }));
    r.pass(SETTLE_MS - 500);
    expect(r.alerts()).toHaveLength(0);
    r.pass(2000);
    expect(r.alerts()).toHaveLength(1);
    expect(r.alerts()[0]).toMatchObject({ aps: { alert: { title: "Tool change: T3" }, category: "TOOL", "interruption-level": "time-sensitive" } });
    r.pass(REMIND_MS[1]! + 60 * 60_000);
    expect(r.alerts().map((a) => a.aps.alert.title)).toEqual(["Tool change: T3", "Still waiting: Tool change: T3", "Still waiting: Tool change: T3"]);
    // the same notification each time, so the phone shows one
    expect(new Set(r.sent.filter((q) => q.pushType === "alert").map((q) => q.collapseId)).size).toBe(1);
    r.push.observe(status({ state: "Run" }));
    r.pass(1000);
    expect(r.sent.at(-1)).toMatchObject({ pushType: "background", payload: { sm: { resolved: [r.alerts()[0]!.sm.key], badge: 0 } } });
  });

  it("stays quiet about what is answered at once", () => {
    const r = rig();
    r.phone();
    r.push.observe(confirm("Clear the bed"));
    r.pass(1000);
    r.push.observe(plan({ status: "running" }));
    r.pass(60_000);
    expect(r.sent).toHaveLength(0);
  });

  it("gives someone at a browser time to answer there, but never holds back an alarm", () => {
    const r = rig();
    r.phone();
    r.t.present = true;
    r.push.observe(confirm("Clear the bed"));
    r.pass(PRESENT_MS - 2000);
    expect(r.alerts()).toHaveLength(0);
    r.push.observe(status({ state: "Alarm", haltReason: 10 }));
    r.pass(1000);
    expect(r.alerts().map((a) => a.aps.alert.title)).toEqual([expect.stringMatching(/^Alarm/)]);
    r.pass(3000);
    expect(r.alerts()).toHaveLength(2);
  });

  it("sends one notification for one stop: the alarm, not the job and the step it stopped too", () => {
    const r = rig();
    r.phone();
    r.push.observe(job({ phase: "running" }));
    r.push.observe({ type: "notify", level: "error", title: "Job failed", body: "Alarm 21: e-stop" } as ServerMessage); // before the status says so
    r.push.observe(job({ phase: "failed", message: "Alarm 21: e-stop" }));
    r.push.observe({ type: "humanRequests", requests: [{ kind: "gate_failed", runId: "r", piece: 1, opId: "op20", failures: ["job: Job failed: Alarm 21: e-stop"] }] } as ServerMessage);
    r.push.observe(status({ state: "Alarm", haltReason: 21 }));
    r.pass(30_000);
    expect(r.alerts().map((a) => a.aps.alert.title)).toEqual([expect.stringMatching(/^Alarm/)]);
  });

  it("still tells about a step that failed its own check", () => {
    const r = rig();
    r.push.observe({ type: "humanRequests", requests: [{ kind: "gate_failed", runId: "r", piece: 1, opId: "op20", failures: ["runout <= 0.05: 0.12"] }] } as ServerMessage);
    expect(r.push.attention.items()).toHaveLength(1);
  });

  it("offers Continue only when the whole prompt fits", () => {
    const r = rig();
    r.push.observe(confirm("x".repeat(READABLE)));
    const [short] = r.push.attention.items();
    expect(short).toMatchObject({ category: "CONFIRM", actions: { continue: { type: "planContinue", id: "p1" } } });
    r.push.observe(confirm("x".repeat(READABLE + 1)));
    const [long] = r.push.attention.items();
    expect(long).toMatchObject({ category: "INFO", actions: {} });
    expect(long!.key).not.toBe(short!.key);
  });

  it("sends one notification when a job and its plan finish together, and none to someone watching", () => {
    const r = rig();
    r.phone();
    r.push.observe(job({ phase: "done" }));
    r.push.observe({ type: "notify", level: "success", title: "Job finished" } as ServerMessage);
    r.pass(1000);
    r.push.observe({ type: "notify", level: "success", title: "Plan finished: Face the stock" } as ServerMessage);
    r.pass(DONE_MS + 1000);
    expect(r.alerts().map((a) => a.aps.alert.title)).toEqual(["Plan finished: Face the stock"]);
    r.t.present = true;
    r.push.observe({ type: "notify", level: "success", title: "Job finished" } as ServerMessage);
    r.pass(DONE_MS + 1000);
    expect(r.alerts()).toHaveLength(1);
  });

  it("says when the machine is lost during a job, not when it is switched off idle", () => {
    const r = rig();
    r.phone();
    r.push.observe(connection("disconnected"));
    r.pass(LOST_MS * 3);
    expect(r.alerts()).toHaveLength(0);
    r.push.observe(connection("connected"));
    r.push.observe(job({}));
    r.push.observe(connection("disconnected"));
    r.pass(LOST_MS - 1000);
    expect(r.alerts()).toHaveLength(0);
    r.pass(2000);
    expect(r.alerts().map((a) => a.aps.alert.title)).toEqual(["Lost the machine during a job"]);
  });

  it("stops reminding about an alarm once the machine is off", () => {
    const r = rig();
    r.phone();
    r.push.observe(status({ state: "Alarm" }));
    r.pass(1000);
    r.push.observe(connection("disconnected"));
    r.pass(GONE_MS + 1000);
    expect(r.push.waiting().badge).toBe(0);
    r.pass(REMIND_MS[1]!);
    expect(r.alerts()).toHaveLength(1);
  });

  it("does not send again, or take back, what still waits after a server restart", () => {
    const a = rig();
    a.phone();
    a.push.observe(status({ state: "Alarm" }));
    a.push.observe(confirm("Clear the bed"));
    a.pass(3000);
    expect(a.alerts()).toHaveLength(2);

    // the new process knows its plans at once, and the machine a few seconds later
    const b = rig({ db: a.db, saved: a.saved });
    const fresh = new PushService({ db: a.db, sender: { send: async (q) => (b.sent.push(q), { status: 200, apnsId: "x", reason: null }), close: async () => undefined }, present: () => false, log: () => undefined, memory: { load: () => a.saved.v, save: () => undefined }, now: () => a.t.now });
    fresh.observe(confirm("Clear the bed"));
    fresh.tick();
    fresh.observe(connection("connected"));
    fresh.observe(status({ state: "Alarm" }));
    a.t.now += 5000;
    fresh.tick();
    expect(b.sent).toHaveLength(0);
  });

  it("respects each phone's own choices", () => {
    const r = rig();
    const one = r.phone();
    r.push.register({ name: "Other", token: "cd".repeat(32), env: "production", topic: TOPIC });
    r.push.setPrefs(one.id, { plans: false });
    r.push.observe(plan({}));
    r.pass(3000);
    expect(r.sent.map((q) => [q.token.slice(0, 2), q.env])).toEqual([["cd", "production"]]);
  });

  it("forgets a token Apple says is dead", async () => {
    const r = rig({ respond: () => ({ status: 410, apnsId: "x", reason: "Unregistered" }) });
    r.phone();
    r.push.observe(plan({}));
    r.pass(3000);
    await r.push.settled();
    expect(r.push.list()[0]).toMatchObject({ hasToken: false, lastError: "Unregistered" });
  });

  it("sends the copilot's reply as plain text when nobody is at a browser", () => {
    const r = rig();
    r.phone();
    const reply = () => {
      r.push.observe({ type: "copilot", event: { kind: "message", conversationId: "c", message: { role: "assistant", text: "## Done\n\nUse **T3**, see [the file](/x)." } } } as unknown as ServerMessage);
      r.push.observe({ type: "copilot", event: { kind: "done", conversationId: "c", stop: "end_turn" } } as unknown as ServerMessage);
    };
    reply();
    expect(r.alerts()[0]?.aps.alert.body).toBe("Done\nUse T3, see the file.");
    r.t.present = true;
    reply();
    expect(r.alerts()).toHaveLength(1);
  });
});

describe("push: Live Activity", () => {
  const live = (r: ReturnType<typeof rig>) => r.sent.filter((q) => q.pushType === "liveactivity").map((q) => ({ token: q.token, priority: q.priority, aps: (q.payload as { aps: Record<string, unknown> }).aps }));

  it("starts with the job, updates on a change at once and on progress each minute, and ends", () => {
    const r = rig();
    const { id } = r.phone();
    r.push.liveTokens(id, { startToken: "aa".repeat(16) });
    r.push.observe(job({ startedAt: 5 }));
    r.pass(1000);
    expect(live(r)).toMatchObject([{ token: "aa".repeat(16), aps: { event: "start", attributes: { key: "job-5", name: "bracket.nc" }, "content-state": { phase: "running" } } }]);
    r.pass(10_000);
    expect(live(r)).toHaveLength(1); // no token to update yet
    r.push.liveTokens(id, { key: "job-5", updateToken: "bb".repeat(16) });
    r.pass(1000);
    expect(live(r)).toHaveLength(2);
    r.pass(LIVE_EVERY_MS);
    expect(live(r)).toHaveLength(3);
    expect(live(r)[2]).toMatchObject({ priority: 5, aps: { event: "update" } });
    r.push.observe(job({ startedAt: 5, phase: "paused" }));
    r.pass(1000);
    expect(live(r)[3]).toMatchObject({ priority: 10, aps: { event: "update", "content-state": { phase: "paused" } } });
    r.push.observe(job({ startedAt: 5, phase: "done" }));
    r.pass(5000);
    expect(live(r)).toHaveLength(5);
    expect(live(r)[4]).toMatchObject({ token: "bb".repeat(16), aps: { event: "end", "content-state": { phase: "done", percent: 100 } } });
    // the next job starts its own
    r.push.observe(job({ startedAt: 9 }));
    r.pass(1000);
    expect(live(r)[5]).toMatchObject({ aps: { event: "start", attributes: { key: "job-9" } } });
  });

  it("ends one whose job finished while the server was down", () => {
    const r = rig();
    const { id } = r.phone();
    r.push.liveTokens(id, { startToken: "aa".repeat(16) });
    r.push.observe(job({ startedAt: 5 }));
    r.pass(1000);
    r.push.liveTokens(id, { key: "job-5", updateToken: "bb".repeat(16) });
    r.push.observe(job({ startedAt: 5, phase: "idle", endedAt: 6 }));
    r.pass(1000);
    expect(live(r).at(-1)).toMatchObject({ aps: { event: "end", "content-state": { phase: "ended" } } });
  });
});

describe("push: routes", () => {
  async function web(dispatch: (m: ClientMessage) => Promise<ServerMessage[]> = async () => []) {
    const r = rig();
    const auth = new Auth(r.db, new Settings(r.db));
    auth.setPassword("correct horse");
    const app = Fastify();
    app.addHook("onRequest", async (req, reply) => {
      const g = auth.check({ cookie: req.headers.cookie, authorization: req.headers.authorization, path: req.url.split("?")[0] });
      if (!g.ok) return reply.code(401).send({ error: g.error });
    });
    app.get("/api/settings", async () => ({}));
    registerPush(app, r.push, auth, { broadcast: () => undefined, observe: () => undefined, present: () => false, dispatch }, () => undefined);
    cleanups.push(() => app.close());
    const cookie = auth.cookieHeader(auth.createSession(), false).split(";")[0]!;
    const call = async (method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", url: string, payload?: object, headers: Record<string, string> = {}) => {
      const res = await app.inject({ method, url, headers, ...(payload ? { payload } : {}) });
      return { status: res.statusCode, body: JSON.parse(res.body) as Record<string, unknown> };
    };
    return { ...r, auth, cookie, call };
  }

  it("lets a phone in with its own token, and only to its own routes", async () => {
    const w = await web();
    const device = { name: "Phone", token: TOKEN, env: "sandbox", topic: TOPIC };
    expect((await w.call("POST", "/api/push/devices", device)).status).toBe(401);
    const { body } = await w.call("POST", "/api/push/devices", device, { cookie: w.cookie });
    const bearer = { authorization: `Bearer ${body["secret"] as string}` };
    expect((await w.call("GET", "/api/push/waiting", undefined, bearer)).status).toBe(200);
    expect((await w.call("GET", "/api/settings", undefined, bearer)).status).toBe(401);
    // registering again (iOS changed the token) keeps the phone
    await w.call("POST", "/api/push/devices", { ...device, token: "cd".repeat(32) }, bearer);
    expect(w.push.list()).toHaveLength(1);
    // a new password signs phones out too
    w.auth.setPassword("battery staple");
    expect((await w.call("GET", "/api/push/waiting", undefined, bearer)).status).toBe(401);
  });

  it("answers what is waiting, and refuses a button for something else", async () => {
    const ran: ClientMessage[] = [];
    const w = await web(async (m) => (ran.push(m), []));
    w.push.observe(confirm("Clear the bed"));
    const key = w.push.waiting().keys[0]!;
    // the plan moved on to another question: the old notification must not answer it
    w.push.observe(confirm("Is the clamp clear of the cut?"));
    const auth = { cookie: w.cookie };
    expect((await w.call("POST", "/api/push/answer", { key, action: "continue" }, auth)).status).toBe(409);
    expect(ran).toEqual([]);
    const next = w.push.waiting().keys[0]!;
    expect((await w.call("POST", "/api/push/answer", { key: next, action: "start" }, auth)).status).toBe(409);
    expect((await w.call("POST", "/api/push/answer", { key: next, action: "continue" }, auth)).status).toBe(200);
    expect(ran).toEqual([{ type: "planContinue", id: "p1" }]);
  });

  it("passes on why the server refused", async () => {
    const w = await web(async () => {
      throw new Error("The machine isn't connected");
    });
    const request = { kind: "check", runId: "r", piece: 1, opId: "o", question: "Flat?" } as unknown as HumanRequest;
    w.push.observe({ type: "humanRequests", requests: [request] });
    const res = await w.call("POST", "/api/push/answer", { key: w.push.waiting().keys[0], action: "yes" }, { cookie: w.cookie });
    expect(res).toEqual({ status: 409, body: { error: "The machine isn't connected" } });
  });
});
