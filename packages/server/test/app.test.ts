import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { DEFAULT_SAFETY_CONFIG, type AiModelList, type AiTestResult, type EventsPage, type PublicSettings, type ServerMessage, type SessionInfo } from "@spindlemate/protocol";
import type { AdminDeps } from "../src/copilot/admin.js";
import { buildApp } from "../src/app.js";
import { Auth, hashPassword, verifyPassword } from "../src/auth.js";
import { CameraBroker, type CameraSource } from "../src/camera.js";
import { DEFAULT_DRIVER_OPTIONS, MachineDriver } from "../src/driver.js";
import { JobService } from "../src/jobs.js";
import { Library } from "../src/library.js";
import { Settings } from "../src/settings.js";
import { Store } from "../src/store.js";
import { tcpTransport } from "makera-z1/node";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

class NullSource implements CameraSource {
  starts = 0;
  start(): void {
    this.starts++;
  }
  stop(): void {}
}

async function setup(aiAdmin?: AdminDeps) {
  // The driver is never started: no machine, no sockets.
  const driver = new MachineDriver({ ...DEFAULT_DRIVER_OPTIONS, host: undefined, transport: tcpTransport, readOnly: false, discoveryPort: undefined });
  const store = new Store(":memory:");
  const library = new Library(store.db, mkdtempSync(join(tmpdir(), "mc-lib-")), () => undefined);
  const jobs = new JobService(driver, library);
  const settings = new Settings(store.db);
  const auth = new Auth(store.db, settings);
  const source = new NullSource();
  const camera = new CameraBroker(source);
  const app = await buildApp({ driver, store, library, jobs, settings, auth, camera, webDist: undefined, jogHeartbeatTimeoutMs: 400, logger: false, ...(aiAdmin ? { aiAdmin } : {}) });
  await app.listen({ host: "127.0.0.1", port: 0 });
  cleanups.push(() => app.close());
  const addr = app.server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  const json = async <T>(method: string, path: string, body?: unknown, cookie?: string) => {
    const res = await app.inject({
      method: method as "GET",
      url: path,
      ...(body !== undefined ? { payload: body as object } : {}),
      ...(cookie ? { headers: { cookie } } : {}),
    });
    return { status: res.statusCode, body: (res.body ? JSON.parse(res.body) : undefined) as T, headers: res.headers };
  };
  return { app, store, settings, auth, port, json, source };
}

const cookieOf = (h: Record<string, unknown>): string => String(h["set-cookie"]).split(";")[0] ?? "";

describe("settings", () => {
  it("Settings → Copilot asks the chosen provider for its models and tests a draft without saving it", async () => {
    const asked: { provider: string; key: string | undefined }[] = [];
    const { json, settings } = await setup({
      anthropic: (s) => ((asked.push({ provider: s.provider, key: s.apiKey }), { models: { list: () => ({ async *[Symbol.asyncIterator]() { yield { id: "claude-opus-5-5", display_name: "Claude Opus 5.5", line: "opus", created_at: "2026-09-01T00:00:00Z", lifecycle: "active", capabilities: null }; } }) } }) as never),
      provider: (s) => ({ id: "t", userMessage: () => [], toolResults: () => [], turn: async () => ({ assistant: [], text: `OK from ${s.model}`, toolCalls: [], stop: "end_turn", stopDetail: undefined }) }),
    });
    await json("PUT", "/api/settings/ai", { provider: "anthropic", model: "claude-opus-5-5", baseUrl: undefined, apiKey: "sk-ant-stored" });
    const m = await json<AiModelList>("GET", "/api/ai/models?provider=anthropic");
    expect(m.body).toMatchObject({ source: "provider", models: [{ id: "claude-opus-5-5", featured: true }] });
    expect(asked).toEqual([{ provider: "anthropic", key: "sk-ant-stored" }]);
    const t = await json<AiTestResult>("POST", "/api/ai/test", { provider: "anthropic", model: "claude-sonnet-5-5", baseUrl: undefined });
    expect(t.body).toMatchObject({ ok: true, model: "claude-sonnet-5-5", reply: "OK from claude-sonnet-5-5" });
    expect(settings.get("ai").providers.anthropic?.model).toBe("claude-opus-5-5"); // a test doesn't save
    expect((await json("POST", "/api/ai/test", { provider: "anthropic", model: "m", effort: "huge" })).status).toBe(400);
  });

  it("returns defaults and never leaks the API key", async () => {
    const { json, store } = await setup();
    const r = await json<PublicSettings>("GET", "/api/settings");
    expect(r.body.safety).toEqual(DEFAULT_SAFETY_CONFIG);
    expect(r.body.approvalMode).toBe("plan_with_checkpoints");
    expect(r.body.ai).toMatchObject({ provider: "anthropic", model: "tier:opus", resolvedModel: "claude-opus-5-5", hasApiKey: false, fallbacks: true });
    expect(["env", "none"]).toContain(r.body.ai.keySource);
    expect(r.body.camera).toEqual({ source: "z1" });
    expect(r.body.auth.hasPassword).toBe(false);

    const put = await json<PublicSettings>("PUT", "/api/settings/ai", { provider: "openai", model: "gpt-x", baseUrl: "https://example.com/v1", apiKey: "sk-secret" });
    expect(put.status).toBe(200);
    expect(put.body.ai.hasApiKey).toBe(true);
    expect(JSON.stringify(put.body)).not.toContain("sk-secret");
    expect(JSON.stringify((await json("GET", "/api/settings")).body)).not.toContain("sk-secret");
    expect(JSON.stringify(store.recent())).not.toContain("sk-secret");

    // omitting apiKey keeps it; "" clears it
    await json("PUT", "/api/settings/ai", { provider: "openai", model: "gpt-y", baseUrl: undefined });
    expect((await json<PublicSettings>("GET", "/api/settings")).body.ai).toMatchObject({ model: "gpt-y", hasApiKey: true });
    await json("PUT", "/api/settings/ai", { provider: "openai", model: "gpt-y", apiKey: "" });
    expect((await json<PublicSettings>("GET", "/api/settings")).body.ai.hasApiKey).toBe(false);
  });

  it("validates input and refuses non-writable keys", async () => {
    const { json } = await setup();
    expect((await json("PUT", "/api/settings/approvalMode", { value: "yolo" })).status).toBe(400);
    expect((await json("PUT", "/api/settings/approvalMode", { value: "per_step" })).status).toBe(200);
    expect((await json<PublicSettings>("GET", "/api/settings")).body.approvalMode).toBe("per_step");
    expect((await json("PUT", "/api/settings/safety", { ...DEFAULT_SAFETY_CONFIG, positionTolerance: 0 })).status).toBe(400);
    expect((await json("PUT", "/api/settings/safety", { ...DEFAULT_SAFETY_CONFIG, confirm: { nope: true } })).status).toBe(400);
    expect((await json("PUT", "/api/settings/safety", { ...DEFAULT_SAFETY_CONFIG, confirm: { probe: false }, denylist: ["dfu", " rm "] })).status).toBe(200);
    expect((await json<PublicSettings>("GET", "/api/settings")).body.safety.denylist).toEqual(["dfu", "rm"]);
    expect((await json("PUT", "/api/settings/ai", { provider: "x", model: "m" })).status).toBe(400);
    expect((await json("PUT", "/api/settings/ai", { provider: "openai", model: "m", baseUrl: "ftp://x" })).status).toBe(400);
    expect((await json("PUT", "/api/settings/auth", { passwordHash: "x" })).status).toBe(404);
    expect((await json("PUT", "/api/settings/mcpTokens", [])).status).toBe(404);
    expect((await json("PUT", "/api/settings/camera", { source: "z1" })).status).toBe(200);
    expect((await json("PUT", "/api/settings/camera", { source: "usb" })).status).toBe(400);
  });

  it("broadcasts a settings message on change", async () => {
    const { json, port } = await setup();
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const msgs: ServerMessage[] = [];
    ws.on("message", (d) => msgs.push(JSON.parse(String(d)) as ServerMessage));
    await new Promise((r) => ws.once("open", r));
    cleanups.push(() => ws.close());
    await json("PUT", "/api/settings/approvalMode", { value: "plan_and_chain" });
    await new Promise((r) => setTimeout(r, 100));
    const m = msgs.find((x) => x.type === "settings");
    expect(m?.type === "settings" && m.settings.approvalMode).toBe("plan_and_chain");
  });
});

describe("auth", () => {
  it("hashes with salted scrypt", async () => {
    const a = hashPassword("hunter22");
    expect(a).not.toBe(hashPassword("hunter22"));
    expect(await verifyPassword("hunter22", a)).toBe(true);
    expect(await verifyPassword("hunter23", a)).toBe(false);
  });

  it("is open until a password is set, then guards /api and /ws", async () => {
    const { app, json, port } = await setup();
    expect((await json<SessionInfo>("GET", "/api/session")).body).toEqual({ authRequired: false, loggedIn: true });
    expect((await json("GET", "/api/files")).status).toBe(200);

    const set = await json("POST", "/api/password", { password: "short" });
    expect(set.status).toBe(400);
    const ok = await json("POST", "/api/password", { password: "correct horse" });
    expect(ok.status).toBe(200);
    const cookie = cookieOf(ok.headers);
    expect(String(ok.headers["set-cookie"])).toMatch(/HttpOnly; SameSite=Lax/);
    expect(String(ok.headers["set-cookie"])).not.toMatch(/Secure/);

    // logged out
    expect((await json<SessionInfo>("GET", "/api/session")).body).toEqual({ authRequired: true, loggedIn: false });
    expect((await json("GET", "/api/files")).status).toBe(401);
    expect((await json("GET", "/api/settings")).status).toBe(401);
    expect((await json("PUT", "/api/settings/approvalMode", { value: "per_step" })).status).toBe(401);
    expect((await json("POST", "/api/password", { password: "another one!" })).status).toBe(401);
    expect((await json("GET", "/api/health")).status).toBe(200);
    expect((await json("GET", "/api/files", undefined, "z1_session=forged.sig")).status).toBe(401);
    // bearer is a hook that currently rejects
    const bearer = await app.inject({ method: "GET", url: "/api/files", headers: { authorization: "Bearer abc" } });
    expect(bearer.statusCode).toBe(401);

    // logged in via the cookie from setting the password
    expect((await json<SessionInfo>("GET", "/api/session", undefined, cookie)).body).toEqual({ authRequired: true, loggedIn: true });
    expect((await json("GET", "/api/files", undefined, cookie)).status).toBe(200);

    // websocket upgrade
    const denied = await new Promise<number>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      ws.on("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
      ws.on("open", () => resolve(200));
      ws.on("error", () => undefined);
    });
    expect(denied).toBe(401);
    const camDenied = await new Promise<number>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/camera`);
      ws.on("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
      ws.on("open", () => resolve(200));
      ws.on("error", () => undefined);
    });
    expect(camDenied).toBe(401);
    const allowed = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { cookie } });
    await new Promise((r, j) => {
      allowed.once("open", r);
      allowed.once("error", j);
    });
    allowed.close();
  });

  it("login, logout, wrong password, throttling", async () => {
    const { json, auth } = await setup();
    auth.setPassword("correct horse");
    expect((await json("POST", "/api/login", { password: "nope" })).status).toBe(401);
    const res = await json("POST", "/api/login", { password: "correct horse" });
    expect(res.status).toBe(200);
    const cookie = cookieOf(res.headers);
    expect((await json("GET", "/api/files", undefined, cookie)).status).toBe(200);

    expect((await json("POST", "/api/logout", {}, cookie)).status).toBe(200);
    expect((await json("GET", "/api/files", undefined, cookie)).status).toBe(401);

    for (let i = 0; i < 5; i++) await json("POST", "/api/login", { password: "bad" });
    expect((await json("POST", "/api/login", { password: "correct horse" })).status).toBe(429);
  });

  it("sets Secure on x-forwarded-proto https and expires sessions after 30 days", async () => {
    const { app, auth, store } = await setup();
    auth.setPassword("correct horse");
    const res = await app.inject({
      method: "POST",
      url: "/api/login",
      payload: { password: "correct horse" },
      headers: { "x-forwarded-proto": "https" },
    });
    expect(String(res.headers["set-cookie"])).toMatch(/; Secure/);
    expect(String(res.headers["set-cookie"])).toMatch(/Max-Age=2592000/);
    const cookie = cookieOf(res.headers);
    expect(auth.hasSession(cookie)).toBe(true);
    store.db.prepare("UPDATE sessions SET expires_at = ?").run(Date.now() - 1);
    expect(auth.hasSession(cookie)).toBe(false);
  });

  it("changing the password signs out existing sessions", async () => {
    const { auth, json } = await setup();
    auth.setPassword("correct horse");
    const cookie = `z1_session=${encodeURIComponent(auth.createSession())}`;
    expect((await json("GET", "/api/files", undefined, cookie)).status).toBe(200);
    expect((await json("POST", "/api/password", { password: "new password!" }, cookie)).status).toBe(200);
    expect((await json("GET", "/api/files", undefined, cookie)).status).toBe(401);
    expect(await auth.login("new password!")).toBeTypeOf("string");
  });
});

describe("events", () => {
  it("paginates and filters", async () => {
    const { json, store } = await setup();
    for (let i = 0; i < 12; i++) store.log(i % 2 ? "ui" : "machine", i % 3 ? "command" : "alarm", { i });
    const p1 = (await json<EventsPage>("GET", "/api/events?limit=5")).body;
    expect(p1.events).toHaveLength(5);
    expect(p1.events[0]?.id).toBeGreaterThan(p1.events[4]?.id ?? 0);
    expect(p1.nextBefore).toBe(p1.events[4]?.id);
    expect(p1.types).toEqual(["alarm", "command"]);
    const p2 = (await json<EventsPage>("GET", `/api/events?limit=5&before=${p1.nextBefore}`)).body;
    expect(p2.events.every((e) => e.id < (p1.nextBefore ?? 0))).toBe(true);
    const p3 = (await json<EventsPage>("GET", `/api/events?limit=5&before=${p2.nextBefore}`)).body;
    expect(p3.events).toHaveLength(2);
    expect(p3.nextBefore).toBeUndefined();
    const f = (await json<EventsPage>("GET", "/api/events?type=alarm&source=machine&limit=50")).body;
    expect(f.events.length).toBeGreaterThan(0);
    expect(f.events.every((e) => e.type === "alarm" && e.source === "machine")).toBe(true);
  });
});

describe("/ws/camera", () => {
  it("subscribes to the broker and starts the upstream lazily", async () => {
    const { port, source } = await setup();
    expect(source.starts).toBe(0);
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/camera`);
    const texts: string[] = [];
    ws.on("message", (d, bin) => {
      if (!bin) texts.push(String(d));
    });
    await new Promise((r) => ws.once("open", r));
    cleanups.push(() => ws.close());
    await new Promise((r) => setTimeout(r, 100));
    expect(source.starts).toBe(1);
    expect(texts.some((t) => JSON.parse(t).state === "idle" || JSON.parse(t).state === "connecting")).toBe(true);
  });
});
