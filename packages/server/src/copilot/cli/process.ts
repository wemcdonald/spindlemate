/**
 * Running the subscription CLIs (Claude Code, Codex): finding the real binary, a clean
 * environment, JSON-lines output, and an abort that kills the whole process group.
 * Nothing here reads the CLIs' logins; only the CLIs themselves touch them.
 */
import { spawn } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";

export type CliName = "claude" | "codex";

const BIN_ENV: Record<CliName, string> = { claude: "CLAUDE_BIN", codex: "CODEX_BIN" };

function executable(p: string): boolean {
  try {
    accessSync(p, constants.X_OK);
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

/**
 * The CLI's real binary: CLAUDE_BIN / CODEX_BIN, else the first one on PATH, else ~/.local/bin
 * (where both installers put it). Shell aliases and functions don't exist here, so a wrapper
 * alias in Will's shell never runs.
 */
export function resolveCli(cli: CliName, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const override = env[BIN_ENV[cli]];
  if (override) return executable(override) ? override : undefined;
  const dirs = (env["PATH"] ?? "").split(delimiter).filter(Boolean);
  dirs.push(join(homedir(), ".local", "bin"));
  for (const d of dirs) {
    const p = join(d, cli);
    if (executable(p)) return p;
  }
  return undefined;
}

/**
 * The environment a CLI runs with: the server's, minus API keys (so the CLI uses the plan's
 * login, not a key the server happens to have) and minus markers of an enclosing CLI session.
 */
export function cliEnv(env: NodeJS.ProcessEnv = process.env, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    if (/^(ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN|AI_API_KEY|OPENAI_API_KEY|CODEX_API_KEY|CLAUDECODE|CLAUDE_CODE_ENTRYPOINT|CLAUDE_CODE_SSE_PORT|CLAUDE_BIN|CODEX_BIN)$/.test(k)) continue;
    out[k] = v;
  }
  return { ...out, ...extra };
}

export interface RunOptions {
  bin: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** written to stdin, then stdin closes */
  stdin: string;
  signal: AbortSignal | undefined;
  /** each stdout line that parses as JSON */
  onEvent: (e: Record<string, unknown>) => void;
  /** SIGTERM, then SIGKILL after this long. Default 2000 ms. */
  killAfterMs?: number;
}

export interface RunResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  /** the last 4 KB of stderr */
  stderr: string;
  aborted: boolean;
}

export class CliSpawnError extends Error {
  constructor(
    message: string,
    readonly code: string | undefined,
  ) {
    super(message);
  }
}

/** Runs the CLI in its own process group; the signal kills the group (the CLI and anything it started). */
export function runJsonl(o: RunOptions): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    if (o.signal?.aborted) {
      resolve({ code: null, signal: null, stderr: "", aborted: true });
      return;
    }
    const child = spawn(o.bin, o.args, { cwd: o.cwd, env: o.env, stdio: ["pipe", "pipe", "pipe"], detached: true });
    let stderr = "";
    let buf = "";
    let aborted = false;
    let killTimer: NodeJS.Timeout | undefined;
    const killGroup = (sig: NodeJS.Signals) => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, sig);
      } catch {
        /* already gone */
      }
    };
    const onAbort = () => {
      aborted = true;
      killGroup("SIGTERM");
      killTimer = setTimeout(() => killGroup("SIGKILL"), o.killAfterMs ?? 2000);
      killTimer.unref();
    };
    o.signal?.addEventListener("abort", onAbort, { once: true });
    const line = (l: string) => {
      const t = l.trim();
      if (!t.startsWith("{")) return;
      let e: unknown;
      try {
        e = JSON.parse(t);
      } catch {
        return;
      }
      if (typeof e === "object" && e !== null && !Array.isArray(e)) o.onEvent(e as Record<string, unknown>);
    };
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (d: string) => {
      buf += d;
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        const l = buf.slice(0, i);
        buf = buf.slice(i + 1);
        try {
          line(l);
        } catch (e) {
          // a handler threw (a parse decided the turn failed): stop the CLI and report it
          onAbort();
          reject(e instanceof Error ? e : new Error(String(e)));
        }
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (d: string) => {
      stderr = (stderr + d).slice(-4096);
    });
    child.stdin.on("error", () => undefined); // the CLI may exit before reading it all
    child.stdin.end(o.stdin);
    child.on("error", (e: NodeJS.ErrnoException) => {
      o.signal?.removeEventListener("abort", onAbort);
      reject(new CliSpawnError(e.message, e.code));
    });
    child.on("close", (code, sig) => {
      o.signal?.removeEventListener("abort", onAbort);
      if (killTimer) clearTimeout(killTimer);
      if (buf.trim()) {
        try {
          line(buf);
        } catch (e) {
          reject(e instanceof Error ? e : new Error(String(e)));
          return;
        }
      }
      resolve({ code, signal: sig, stderr, aborted });
    });
  });
}

/** A short command's output (status checks): never throws, gives up after `timeoutMs`. */
export function runShort(bin: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs = 10_000): Promise<{ code: number | null; stdout: string; stderr: string; error: string | undefined }> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let child;
    try {
      child = spawn(bin, args, { env, stdio: ["ignore", "pipe", "pipe"], timeout: timeoutMs });
    } catch (e) {
      resolve({ code: null, stdout, stderr, error: e instanceof Error ? e.message : String(e) });
      return;
    }
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d: string) => (stdout = (stdout + d).slice(-16_384)));
    child.stderr.on("data", (d: string) => (stderr = (stderr + d).slice(-16_384)));
    child.on("error", (e) => resolve({ code: null, stdout, stderr, error: e.message }));
    child.on("close", (code) => resolve({ code, stdout, stderr, error: undefined }));
  });
}

/** Local "15:00" for a reset time (unix seconds or ms). */
export function clockAt(t: number): string {
  const d = new Date(t < 1e12 ? t * 1000 : t);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/** The first meaningful line of a CLI's error text, without anything key-shaped. */
export function firstLine(s: string, max = 300): string {
  const l = s.split("\n").map((x) => x.trim()).find((x) => x !== "") ?? "";
  return redact(l).slice(0, max);
}

export function redact(s: string): string {
  return s.replace(/\b(sk-[A-Za-z0-9_*.-]{6,}|mccli_[A-Za-z0-9_-]{8,}|eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_.-]+)/g, "…");
}
