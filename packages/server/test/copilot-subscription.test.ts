import { describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Settings, validateAi, ValidationError } from "../src/settings.js";
import { createProvider, effectiveFor } from "../src/copilot/factory.js";
import { ClaudeCodeProvider } from "../src/copilot/cli/claudeCode.js";
import { CodexProvider } from "../src/copilot/cli/codex.js";
import { AnthropicProvider } from "../src/copilot/anthropic.js";
import { checkCli, SubscriptionStatus, type StatusRunner } from "../src/copilot/cli/status.js";
import { offlineModels } from "../src/copilot/admin.js";
import { resolveCli } from "../src/copilot/cli/process.js";
import type { AiModelList, AiTestResult, PublicSettings } from "@spindlemate/protocol";
import { buildApp } from "../src/app.js";
import { Auth } from "../src/auth.js";
import { CameraBroker } from "../src/camera.js";
import { DEFAULT_DRIVER_OPTIONS, MachineDriver } from "../src/driver.js";
import { JobService } from "../src/jobs.js";
import { Library } from "../src/library.js";
import { Store } from "../src/store.js";
import { tcpTransport } from "makera-z1/node";
import type { AiSettings } from "../src/copilot/provider.js";

const noEnv = { PATH: "" } as NodeJS.ProcessEnv;

describe("access: key or subscription", () => {
  it("validates, stores only subscription, and keeps the rest of the entry", () => {
    const cur = { provider: "anthropic" as const, providers: { anthropic: { model: "tier:opus", apiKey: "sk-ant-x" } } };
    const sub = validateAi({ provider: "anthropic", access: "subscription" }, cur);
    expect(sub.providers.anthropic).toEqual({ model: "tier:opus", apiKey: "sk-ant-x", access: "subscription" });
    const back = validateAi({ provider: "anthropic", access: "key" }, sub);
    expect(back.providers.anthropic).toEqual({ model: "tier:opus", apiKey: "sk-ant-x" });
    expect(validateAi({ provider: "openai", access: "subscription", model: "tier:sol" }, cur).providers.openai?.access).toBe("subscription");
    // omitted: kept
    expect(validateAi({ provider: "anthropic", effort: "high" }, sub).providers.anthropic?.access).toBe("subscription");
    expect(() => validateAi({ provider: "google", access: "subscription" }, cur)).toThrow(ValidationError);
    expect(() => validateAi({ provider: "anthropic", access: "plan" }, cur)).toThrow(/access must be key or subscription/);
  });

  it("the public view shows access, the CLI status, and no key needed", () => {
    const s = new Settings(new Database(":memory:"));
    s.subscriptionStatus = (cli) => ({ cli, found: true, version: "1.2.3", signedIn: cli === "claude", detail: cli === "claude" ? "Signed in with a Claude Max plan" : "Not signed in: run `codex login` once." });
    s.put("ai", { provider: "anthropic", access: "subscription" });
    const v = s.publicView(noEnv);
    expect(v.ai.access).toBe("subscription");
    expect(v.ai.keySource).toBe("none");
    expect(v.ai.providers.anthropic).toMatchObject({ access: "subscription", subscription: { cli: "claude", found: true, version: "1.2.3", signedIn: true, detail: "Signed in with a Claude Max plan" } });
    expect(v.ai.providers.openai).toMatchObject({ access: "key", subscription: { cli: "codex", signedIn: false } });
    expect(v.ai.providers.google.subscription).toBeUndefined();
    expect(v.ai.providers.google.access).toBe("key");
  });

  it("effective settings carry access; the factory builds the CLI provider for it", () => {
    const stored = { provider: "anthropic" as const, providers: { anthropic: { model: "tier:opus", access: "subscription" as const }, openai: { model: "tier:sol", access: "subscription" as const }, google: { model: "tier:pro", access: "subscription" as const } } };
    const a = effectiveFor(stored, "anthropic", noEnv);
    expect(a.access).toBe("subscription");
    expect(a.model).toMatch(/^claude-opus/); // the tier resolves as with a key
    expect(createProvider(a)).toBeInstanceOf(ClaudeCodeProvider);
    expect(createProvider(effectiveFor(stored, "openai", noEnv))).toBeInstanceOf(CodexProvider);
    expect(effectiveFor(stored, "google", noEnv).access).toBeUndefined(); // no subscription there
    expect(createProvider(effectiveFor({ ...stored, providers: { anthropic: { model: "tier:opus" } } }, "anthropic", noEnv))).toBeInstanceOf(AnthropicProvider);
  });

  it("models without a key: the same tiers from the built-in list, no error", () => {
    const s = effectiveFor({ provider: "openai", providers: { openai: { model: "tier:sol", access: "subscription" } } }, "openai", noEnv);
    const l = offlineModels(s, undefined);
    expect(l.source).toBe("builtin");
    expect(l.error).toBeUndefined();
    expect(l.tiers?.map((t) => t.tier)).toContain("sol");
  });
});

describe("subscription CLI status", () => {
  const dir = mkdtempSync(join(tmpdir(), "cli-status-"));
  const bin = (name: string) => {
    const p = join(dir, name);
    writeFileSync(p, "#!/bin/sh\nexit 0\n");
    chmodSync(p, 0o755);
    return p;
  };
  const claude = bin("claude");
  const codex = bin("codex");
  const runner = (answers: Record<string, { code: number; stdout?: string; stderr?: string }>): StatusRunner & { calls: string[] } => {
    const calls: string[] = [];
    const f = async (_bin: string, args: string[]) => {
      calls.push(args.join(" "));
      const a = answers[args.join(" ")] ?? { code: 1 };
      return { code: a.code, stdout: a.stdout ?? "", stderr: a.stderr ?? "", error: undefined };
    };
    return Object.assign(f, { calls });
  };

  it("finds the binary on PATH (or CLAUDE_BIN), never a shell alias", () => {
    expect(resolveCli("claude", { PATH: dir })).toBe(claude);
    expect(resolveCli("codex", { PATH: `/nope:${dir}` })).toBe(codex);
    expect(resolveCli("claude", { PATH: dir, CLAUDE_BIN: codex })).toBe(codex);
    expect(resolveCli("claude", { PATH: dir, CLAUDE_BIN: join(dir, "missing") })).toBeUndefined();
  });

  it("Claude Code: from `claude auth status --json`, without the account details", async () => {
    const run = runner({ "--version": { code: 0, stdout: "2.1.339 (Claude Code)\n" }, "auth status --json": { code: 0, stdout: JSON.stringify({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max", email: "someone@example.com", orgName: "Org" }) } });
    const s = await checkCli("claude", { PATH: dir }, run);
    expect(s).toEqual({ cli: "claude", found: true, version: "2.1.339", signedIn: true, detail: "Signed in with a Claude Max plan" });
    expect(JSON.stringify(s)).not.toMatch(/example\.com|Org/);
    const out = await checkCli("claude", { PATH: dir }, runner({ "auth status --json": { code: 1, stdout: JSON.stringify({ loggedIn: false }) } }));
    expect(out).toMatchObject({ signedIn: false, detail: "Not signed in: run `claude` once and sign in." });
  });

  it("Codex: from `codex login status` (its answer is on stderr), masking a key login", async () => {
    const ok = await checkCli("codex", { PATH: dir }, runner({ "--version": { code: 0, stdout: "codex-cli 0.158.0\n" }, "login status": { code: 0, stderr: "Logged in using ChatGPT\n" } }));
    expect(ok).toEqual({ cli: "codex", found: true, version: "0.158.0", signedIn: true, detail: "Signed in with ChatGPT" });
    const key = await checkCli("codex", { PATH: dir }, runner({ "login status": { code: 0, stderr: "Logged in using an API key - sk-proj-***ABCD\n" } }));
    expect(key.detail).toBe("Signed in, but with an API key, not a ChatGPT plan");
    const no = await checkCli("codex", { PATH: dir }, runner({ "login status": { code: 1, stderr: "Not logged in\n" } }));
    expect(no).toMatchObject({ signedIn: false });
    expect(await checkCli("codex", { PATH: "/nope", CODEX_BIN: join(dir, "missing") }, runner({}))).toMatchObject({ found: false, signedIn: undefined });
  });

  it("caches about a minute", async () => {
    let t = 0;
    const run = runner({ "login status": { code: 0, stderr: "Logged in using ChatGPT" } });
    const st = new SubscriptionStatus({ env: { PATH: dir }, run, now: () => t });
    expect(st.get("codex")).toBeUndefined();
    await st.fresh("codex");
    const n = run.calls.length;
    t = 30_000;
    await st.fresh("codex");
    expect(run.calls.length).toBe(n);
    t = 61_000;
    await st.fresh("codex");
    expect(run.calls.length).toBeGreaterThan(n);
    expect(st.get("codex")?.signedIn).toBe(true);
  });
});

describe("Settings → Copilot routes with a subscription", () => {
  it("PUT access, the public view's CLI status, models without a key, and a one-turn test through the CLI", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cli-app-"));
    for (const n of ["claude", "codex"]) {
      writeFileSync(join(dir, n), "#!/bin/sh\nexit 0\n");
      chmodSync(join(dir, n), 0o755);
    }
    const run: StatusRunner = async (_b, args) => {
      const a = args.join(" ");
      if (a === "--version") return { code: 0, stdout: "codex-cli 0.158.0", stderr: "", error: undefined };
      if (a === "login status") return { code: 0, stdout: "", stderr: "Logged in using ChatGPT", error: undefined };
      return { code: 0, stdout: JSON.stringify({ loggedIn: false }), stderr: "", error: undefined };
    };
    const driver = new MachineDriver({ ...DEFAULT_DRIVER_OPTIONS, host: undefined, transport: tcpTransport, readOnly: false, discoveryPort: undefined });
    const store = new Store(":memory:");
    const library = new Library(store.db, mkdtempSync(join(tmpdir(), "mc-lib-")), () => undefined);
    const settings = new Settings(store.db);
    const tested: AiSettings[] = [];
    vi.stubEnv("OPENAI_API_KEY", ""); // no key from this machine's environment either
    const app = await buildApp({
      driver,
      store,
      library,
      jobs: new JobService(driver, library),
      settings,
      auth: new Auth(store.db, settings),
      camera: new CameraBroker({ start() {}, stop() {} }),
      webDist: undefined,
      jogHeartbeatTimeoutMs: 400,
      logger: false,
      subscriptions: new SubscriptionStatus({ env: { PATH: dir }, run }),
      aiAdmin: {
        openai: () => {
          throw new Error("must not ask the API without a key");
        },
        provider: (s) => (tested.push(s), { id: "t", userMessage: () => [], toolResults: () => [], turn: async () => ({ assistant: [], text: "OK", toolCalls: [], stop: "end_turn", stopDetail: undefined }) }),
      },
    });
    try {
      const inject = async <T>(method: "GET" | "PUT" | "POST", url: string, payload?: object) => {
        const r = await app.inject({ method, url, ...(payload ? { payload } : {}) });
        return { status: r.statusCode, body: JSON.parse(r.body) as T };
      };
      expect((await inject("PUT", "/api/settings/ai", { provider: "openai", access: "subscription", model: "tier:sol" })).status).toBe(200);
      expect((await inject("PUT", "/api/settings/ai", { provider: "xai", access: "subscription" })).status).toBe(400);
      const v = (await inject<PublicSettings>("GET", "/api/settings")).body;
      expect(v.ai.provider).toBe("openai");
      expect(v.ai.access).toBe("subscription");
      expect(v.ai.providers.openai.subscription).toEqual({ cli: "codex", found: true, version: "0.158.0", signedIn: true, detail: "Signed in with ChatGPT" });
      expect(v.ai.providers.anthropic.subscription).toMatchObject({ cli: "claude", signedIn: false });
      const m = (await inject<AiModelList>("GET", "/api/ai/models?provider=openai")).body;
      expect(m).toMatchObject({ provider: "openai", source: "builtin" });
      expect(m.error).toBeUndefined();
      expect(m.tiers?.length).toBeGreaterThan(0);
      const t = (await inject<AiTestResult>("POST", "/api/ai/test", { provider: "openai" })).body;
      expect(t).toMatchObject({ ok: true, reply: "OK" });
      expect(tested[0]).toMatchObject({ provider: "openai", access: "subscription", apiKey: undefined });
    } finally {
      vi.unstubAllEnvs();
      await app.close();
    }
  });
});
