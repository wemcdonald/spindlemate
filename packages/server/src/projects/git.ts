/**
 * Thin `git` CLI wrapper: execFile with argument arrays (never a shell), no prompts, no hooks,
 * no signing, a fixed controller identity. Every call is bounded by a timeout.
 */
import { execFile } from "node:child_process";

export class GitError extends Error {
  constructor(
    message: string,
    readonly args: string[],
    readonly stderr: string,
    readonly code: number | undefined,
  ) {
    super(message);
    this.name = "GitError";
  }
}

export const CONTROLLER_BRANCH = "controller";
export const CONTROLLER_IDENTITY = { name: "Makera Controller", email: "controller@makera-z1.local" };

const CONFIG = [
  "-c", "core.hooksPath=/dev/null",
  "-c", "commit.gpgsign=false",
  "-c", "tag.gpgsign=false",
  "-c", `user.name=${CONTROLLER_IDENTITY.name}`,
  "-c", `user.email=${CONTROLLER_IDENTITY.email}`,
  "-c", "protocol.ext.allow=never",
  "-c", "core.quotepath=off",
  "-c", "advice.detachedHead=false",
  "-c", "init.defaultBranch=main",
];

export interface GitResult {
  stdout: Buffer;
  stderr: string;
}

export function gitRaw(cwd: string, args: string[], opts: { timeoutMs?: number } = {}): Promise<GitResult> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      [...CONFIG, ...args],
      {
        cwd,
        encoding: "buffer",
        maxBuffer: 128 * 1024 * 1024,
        timeout: opts.timeoutMs ?? 120_000,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "", SSH_ASKPASS: "", LC_ALL: "C", GIT_CONFIG_NOSYSTEM: "1", GIT_SSH_COMMAND: process.env["GIT_SSH_COMMAND"] ?? "ssh -o BatchMode=yes" },
      },
      (err, stdout, stderr) => {
        const errText = stderr.toString("utf8").trim();
        if (err) {
          const code = typeof (err as { code?: unknown }).code === "number" ? ((err as { code: number }).code) : undefined;
          reject(new GitError(`git ${args[0] ?? ""} failed: ${errText || err.message}`, args, errText, code));
          return;
        }
        resolve({ stdout, stderr: errText });
      },
    );
  });
}

export async function git(cwd: string, args: string[], opts: { timeoutMs?: number } = {}): Promise<string> {
  return (await gitRaw(cwd, args, opts)).stdout.toString("utf8");
}

/** Like git(), but returns undefined instead of throwing (for probes like rev-parse of a missing ref). */
export async function gitMaybe(cwd: string, args: string[]): Promise<string | undefined> {
  try {
    return await git(cwd, args);
  } catch {
    return undefined;
  }
}
