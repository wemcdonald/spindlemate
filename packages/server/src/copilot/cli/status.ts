/**
 * Is each subscription CLI installed and signed in? Asked only through the CLIs' own status
 * commands (`claude auth status`, `codex login status`); their logins are never read here.
 * Cached about a minute.
 */
import type { AiSubscriptionStatus } from "@spindlemate/protocol";
import { cliEnv, firstLine, redact, resolveCli, runShort, type CliName } from "./process.js";

export type StatusRunner = typeof runShort;

const PLAN: Record<string, string> = { max: "Max", pro: "Pro", team: "Team", enterprise: "Enterprise", free: "Free" };

/** One CLI's status now (no cache). */
export async function checkCli(cli: CliName, env: NodeJS.ProcessEnv = process.env, run: StatusRunner = runShort): Promise<AiSubscriptionStatus> {
  const bin = resolveCli(cli, env);
  if (!bin) return { cli, found: false, version: undefined, signedIn: undefined, detail: `No \`${cli}\` found on the server's PATH (or set ${cli === "claude" ? "CLAUDE_BIN" : "CODEX_BIN"}).` };
  const e = cliEnv(env);
  const [ver, auth] = await Promise.all([run(bin, ["--version"], e), cli === "claude" ? run(bin, ["auth", "status", "--json"], e) : run(bin, ["login", "status"], e)]);
  const version = /(\d+\.\d+\.\d+[\w.-]*)/.exec(ver.stdout)?.[1];
  if (cli === "claude") {
    let j: { loggedIn?: unknown; authMethod?: unknown; subscriptionType?: unknown } | undefined;
    try {
      j = JSON.parse(auth.stdout) as typeof j;
    } catch {
      j = undefined;
    }
    if (!j || typeof j.loggedIn !== "boolean") return { cli, found: true, version, signedIn: undefined, detail: auth.error ? `Couldn't ask Claude Code: ${auth.error}` : firstLine(auth.stderr || auth.stdout) || "Couldn't tell whether Claude Code is signed in." };
    if (!j.loggedIn) return { cli, found: true, version, signedIn: false, detail: "Not signed in: run `claude` once and sign in." };
    const plan = typeof j.subscriptionType === "string" ? (PLAN[j.subscriptionType] ?? j.subscriptionType) : undefined;
    const viaPlan = j.authMethod === "claude.ai";
    const detail = viaPlan ? `Signed in with a Claude${plan ? ` ${plan}` : ""} plan` : `Signed in, but with ${typeof j.authMethod === "string" ? j.authMethod : "another method"}, not a Claude plan`;
    return { cli, found: true, version, signedIn: true, detail };
  }
  // codex login status: exit 0 and "Logged in using ChatGPT" (an API key login prints a masked key)
  const out = redact(`${auth.stdout}\n${auth.stderr}`).trim();
  if (auth.code === 0 && /logged in/i.test(out)) {
    const chatgpt = /chatgpt/i.test(out);
    return { cli, found: true, version, signedIn: true, detail: chatgpt ? "Signed in with ChatGPT" : "Signed in, but with an API key, not a ChatGPT plan" };
  }
  if (auth.code !== null && /not logged in/i.test(out)) return { cli, found: true, version, signedIn: false, detail: "Not signed in: run `codex login` once." };
  if (auth.code !== null && auth.code !== 0) return { cli, found: true, version, signedIn: false, detail: firstLine(out) || "Not signed in: run `codex login` once." };
  return { cli, found: true, version, signedIn: undefined, detail: auth.error ? `Couldn't ask Codex: ${auth.error}` : "Couldn't tell whether Codex is signed in." };
}

/** Both CLIs' status, cached `maxAgeMs` (default 60 s). `get` never waits; `fresh` does. */
export class SubscriptionStatus {
  private cache = new Map<CliName, { at: number; status: AiSubscriptionStatus }>();
  private inflight = new Map<CliName, Promise<AiSubscriptionStatus>>();
  /** A status changed (app.ts: send the settings again). */
  onChange: (() => void) | undefined;

  constructor(private readonly o: { env?: NodeJS.ProcessEnv; run?: StatusRunner; maxAgeMs?: number; now?: () => number } = {}) {}

  private now(): number {
    return this.o.now?.() ?? Date.now();
  }

  /** The cached status (asking again in the background when stale); undefined before the first answer. */
  get(cli: CliName): AiSubscriptionStatus | undefined {
    const c = this.cache.get(cli);
    if (!c || this.now() - c.at > (this.o.maxAgeMs ?? 60_000)) void this.refresh(cli);
    return c?.status;
  }

  /** The status no older than the cache age, asking when needed. */
  async fresh(cli: CliName, force = false): Promise<AiSubscriptionStatus> {
    const c = this.cache.get(cli);
    if (c && !force && this.now() - c.at <= (this.o.maxAgeMs ?? 60_000)) return c.status;
    return this.refresh(cli);
  }

  async freshAll(force = false): Promise<void> {
    await Promise.all([this.fresh("claude", force), this.fresh("codex", force)]);
  }

  private refresh(cli: CliName): Promise<AiSubscriptionStatus> {
    const running = this.inflight.get(cli);
    if (running) return running;
    const p = checkCli(cli, this.o.env ?? process.env, this.o.run)
      .then((status) => {
        const prev = this.cache.get(cli)?.status;
        this.cache.set(cli, { at: this.now(), status });
        if (prev && JSON.stringify(prev) !== JSON.stringify(status)) this.onChange?.();
        return status;
      })
      .finally(() => this.inflight.delete(cli));
    this.inflight.set(cli, p);
    return p;
  }
}
