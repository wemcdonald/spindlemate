/**
 * Coding tools for the copilot, so it can change a Part itself instead of asking Will to relay
 * changes to another coding agent: list, write and edit files in the open Part's repo, run its
 * scripts (Python, uv, shell) in a sandbox, and commit, pull and push through the Part store.
 *
 * The sandbox (macOS sandbox-exec, or bubblewrap on Linux) lets a command write only inside the
 * Part's folder and a per-Part scratch folder, and hides credentials (~/.ssh, cloud and gh
 * config, the controller's own data such as its database and secrets). Network is open (uv and
 * pip installs) unless Settings turn it off. git push goes through part_git, outside the sandbox,
 * so the sandbox never needs SSH keys. Nothing here talks to the machine.
 *
 * Settings → Copilot → Safety: aiCodes (all writes off), codeNetwork, codeAsk (part_run waits for
 * Will's OK in the Now bar: never, only code the copilot changed, or always) and codePush (off, the controller
 * branch, or also fast-forward the upstream branch).
 */
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, posix, resolve, sep } from "node:path";
import { z } from "zod";
import type { CodeAsk, CodePush, CodeRunAsk, ServerMessage } from "@spindlemate/protocol";
import type { AppExtension } from "../app.js";
import type { CopilotTool } from "../copilot/copilot.js";
import type { ToolOutcome } from "../copilot/tools.js";
import type { JobFiles } from "../jobFiles.js";
import { git } from "./git.js";
import type { Projects } from "./index.js";

export interface CodeToolsDeps {
  projects: Projects;
  /** Settings aiCodes. */
  enabled: () => boolean;
  /** Settings codePush; default "controller". */
  push?: () => CodePush;
  /** Settings codeNetwork; default true. */
  network?: () => boolean;
  /** Settings codeAsk; default "never". */
  ask?: () => CodeAsk;
  /** Where part_run waits for Will's OK. Required unless ask() is always "never". */
  asks?: CodeAsks;
  /** Controller data directory (holds parts/, the database, secrets). Hidden from the sandbox except the Part and its scratch folder. */
  dataDir: string;
  /** The server library and SD card (part_gcode_to_machine). Without it, that tool is left out. */
  jobFiles?: JobFiles | undefined;
  log?: (source: string, type: string, payload: unknown) => void;
}

const OUTPUT_MAX = 24_000;
const WRITE_MAX = 5 * 1024 * 1024;

async function run<T>(fn: () => Promise<T> | T): Promise<ToolOutcome> {
  try {
    return { ok: true, result: await fn() };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

function parse<S extends z.ZodType>(schema: S, input: unknown): z.output<S> {
  const p = schema.safeParse(input ?? {});
  if (!p.success) throw new Error(`Invalid input: ${z.prettifyError(p.error)}`);
  return p.data;
}

/** A repo-relative path, never outside the Part or inside .git. */
export function repoPath(p: string): string {
  if (typeof p !== "string" || p.length === 0 || p.length > 1024 || p.includes("\0")) throw new Error("Invalid path");
  const norm = posix.normalize(p.replace(/\\/g, "/")).replace(/^\.\//, "");
  if (norm.startsWith("/") || norm === ".." || norm.split("/").includes("..")) throw new Error(`Path "${p}" is outside the Part`);
  if (norm.split("/").includes(".git")) throw new Error("Files inside .git can't be changed");
  return norm;
}

/** Keep the start and end of long output. */
export function clip(s: string, max = OUTPUT_MAX): string {
  if (s.length <= max) return s;
  const head = Math.floor(max * 0.4);
  return `${s.slice(0, head)}\n… [${s.length - max} characters cut] …\n${s.slice(s.length - (max - head))}`;
}

const sbString = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

/** Credentials and controller state no Part script should read. */
function hiddenPaths(dataDir: string): string[] {
  const h = homedir();
  return [dataDir, ...[".ssh", ".aws", ".gnupg", ".config/gh", ".config/gcloud", ".netrc", ".docker", ".kube", ".claude", ".anthropic", "Library/Keychains", ".git-credentials"].map((p) => join(h, p))];
}

/**
 * macOS sandbox profile for a copilot CLI (Codex keeps a code runner we can't turn off): it may
 * read and write as usual, except the credentials and the controller's data, which it can't read.
 * Its own work folder (inside the data folder) stays readable. Keychains stay reachable: the CLI's
 * own login may live there, and the keychain is only reached through its service, not files.
 */
export function cliReadGuardProfile(dataDir: string, workDir: string): string {
  const real = (p: string) => (existsSync(p) ? realpathSync(p) : p);
  const hidden = hiddenPaths(real(dataDir))
    .filter((p) => !p.endsWith("Library/Keychains"))
    .map(real);
  return ["(version 1)", "(allow default)", `(deny file-read* ${hidden.map((p) => `(subpath ${sbString(p)})`).join(" ")})`, `(allow file-read* (subpath ${sbString(real(workDir))}))`].join("\n");
}

/** macOS sandbox profile: write only in the Part and its scratch folder; hide credentials and controller data. Last matching rule wins. */
export function macProfile(part: string, scratch: string, dataDir: string, network = true): string {
  const real = (p: string) => (existsSync(p) ? realpathSync(p) : p);
  const hidden = hiddenPaths(real(dataDir)).map(real);
  return [
    "(version 1)",
    "(allow default)",
    '(deny file-write* (subpath "/"))',
    `(allow file-write* (subpath ${sbString(real(part))}) (subpath ${sbString(real(scratch))}) (literal "/dev/null") (literal "/dev/tty") (literal "/dev/dtracehelper") (regex #"^/dev/fd/"))`,
    `(deny file-read* ${hidden.map((p) => `(subpath ${sbString(p)})`).join(" ")})`,
    `(allow file-read* (subpath ${sbString(real(part))}) (subpath ${sbString(real(scratch))}))`,
    // Tools like pip and uv stat every folder above a path (realpath, makedirs). Let them see that
    // the folders above the Part and scratch exist, without listing or reading anything in them.
    `(allow file-read-metadata ${ancestors([real(part), real(scratch)]).map((p) => `(literal ${sbString(p)})`).join(" ")})`,
    ...(network ? [] : ["(deny network*)", "(allow network* (remote unix-socket))"]),
  ].join("\n");
}

/** Every folder above the given paths, up to "/". */
function ancestors(paths: string[]): string[] {
  const out = new Set<string>();
  for (let p of paths) {
    while (dirname(p) !== p) {
      p = dirname(p);
      out.add(p);
    }
  }
  return [...out];
}

type Sandbox = { kind: "sandbox-exec" | "bwrap"; argv: (cmd: string) => string[] } | { kind: "none"; why: string };

function findSandbox(part: string, scratch: string, dataDir: string, network: boolean): Sandbox {
  if (process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec")) {
    const profile = macProfile(part, scratch, dataDir, network);
    return { kind: "sandbox-exec", argv: (cmd) => ["/usr/bin/sandbox-exec", "-p", profile, "/bin/zsh", "-c", cmd] };
  }
  if (process.platform === "linux" && spawnSync("bwrap", ["--version"]).status === 0) {
    const hide = hiddenPaths(dataDir).filter((p) => existsSync(p)).flatMap((p) => (statSync(p).isDirectory() ? ["--tmpfs", p] : ["--ro-bind", "/dev/null", p]));
    return {
      kind: "bwrap",
      argv: (cmd) => ["bwrap", ...(network ? [] : ["--unshare-net"]), "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp", ...hide, "--bind", scratch, scratch, "--bind", part, part, "--chdir", part, "--die-with-parent", "/bin/sh", "-c", cmd],
    };
  }
  return { kind: "none", why: "No sandbox on this computer (needs macOS sandbox-exec or Linux bubblewrap), so the copilot can't run code here." };
}

export interface RunResult {
  exitCode: number | null;
  timedOut: boolean;
  output: string;
  durationSec: number;
  sandbox: string;
}

/** Run a shell command in the Part's folder, sandboxed. */
export function runSandboxed(part: string, scratch: string, dataDir: string, command: string, timeoutSec: number, network = true): Promise<RunResult> {
  for (const d of ["tmp", "cache"]) mkdirSync(join(scratch, d), { recursive: true });
  const sb = findSandbox(part, scratch, dataDir, network);
  if (sb.kind === "none") return Promise.reject(new Error(sb.why));
  const argv = sb.argv(command);
  const started = Date.now();
  return new Promise((resolveRun, reject) => {
    const child = spawn(argv[0]!, argv.slice(1), {
      cwd: part,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        ANTHROPIC_API_KEY: "",
        OPENAI_API_KEY: "",
        TMPDIR: join(scratch, "tmp"),
        // zsh writes here-documents to $TMPPREFIX (default /tmp/zsh), which the sandbox can't write
        TMPPREFIX: join(scratch, "tmp", "zsh"),
        XDG_CACHE_HOME: join(scratch, "cache"),
        UV_CACHE_DIR: join(scratch, "cache", "uv"),
        PIP_CACHE_DIR: join(scratch, "cache", "pip"),
        UV_PROJECT_ENVIRONMENT: join(part, ".venv"),
        PYTHONDONTWRITEBYTECODE: "1",
        MPLBACKEND: "Agg",
        GIT_TERMINAL_PROMPT: "0",
      },
    });
    let out = "";
    const add = (b: Buffer) => {
      out += b.toString("utf8");
      if (out.length > OUTPUT_MAX * 4) out = clip(out, OUTPUT_MAX * 2);
    };
    child.stdout.on("data", add);
    child.stderr.on("data", add);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        process.kill(-child.pid!, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    }, timeoutSec * 1000);
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolveRun({ exitCode: code, timedOut, output: clip(out), durationSec: Math.round((Date.now() - started) / 100) / 10, sandbox: sb.kind });
    });
  });
}

const DESC = {
  ls: "List files in the open Part's repo (tracked and new, not ignored), optionally under a folder. Read one with read_part_file. Nothing to approve.",
  write:
    "Create or overwrite a file in the open Part's repo (working copy; not committed until part_git commit). For G-code, scripts, notes, PART.md, decisions.md. process.yaml: prefer process_update. Refused for a file a running op is using. Nothing to approve: the machine is not touched.",
  edit: "Replace exact text in a file of the open Part's repo (old_string must occur once unless replace_all). Read the file first (read_part_file). Not committed until part_git commit.",
  run:
    "Run a shell command (zsh on macOS) in the open Part's folder, in a sandbox: it can write only inside the Part's folder and a scratch folder, can't read credentials or the controller's data, and can't push (use part_git). Network may be off (Will's setting; the result says). Will may have to OK the command first in the Now bar (his setting): then this waits for his answer. For the Part's own scripts: `uv run python gen.py`, `python3 -c ...`, tests, git status/diff/log. Output is cut to the start and end when long. Default timeout 120 s, max 900 s. " +
    "Never moves the machine. Don't run anything that would talk to the machine's network address.",
  toMachine:
    "Put a G-code file from the open Part on the machine: copies its committed version (HEAD of the controller branch) into the server library (Files panel), then onto the SD card as /sd/gcodes/<file name> unless sd is false. " +
    "Refused when the file has uncommitted changes (part_git commit first) or while a job or plan runs. A file of the same name on the card is replaced. " +
    "The result gives the md5 and size it sent; `sd.sent: false` means the card already held exactly these bytes (the machine compares MD5s). That comparison is the way to check a card file: `md5sum` and `cat` don't work on this firmware. " +
    "Older library copies of the same name stay in the library (listed in olderLibraryCopies); the newest wins when a file is picked by name. Run steps don't need this: a cut step sends the Part's committed file itself. Moves nothing. Nothing to approve.",
  git:
    "Git in the open Part's repo, on the controller branch. status/diff/log: read. commit: commits every change (edits, new files, deletions) with your message, and registers process.yaml changes as a new process version (runs keep theirs until Will adopts it). fetch: what a pull would bring. pull: merge Will's upstream branch (refused with uncommitted changes, or when it changes a running op's file). push: push the controller branch to origin/controller, and, if Will's setting allows, fast-forward his upstream branch (main) too (never forced). The result says what was pushed; refused when Will turned pushing off. discard: undo uncommitted changes to one path.",
};

export function copilotCodeTools(d: CodeToolsDeps): CopilotTool[] {
  const p = d.projects;
  const partFor = (conv: string) => p.agents.partOf(conv) ?? p.agents.openPart;
  const need = (conv: string, write: boolean): { id: string; root: string } => {
    if (write && !d.enabled()) throw new Error("Will turned this off (Settings → Copilot → Safety: edits and runs code in Parts). Tell Will what you'd change instead.");
    const id = partFor(conv);
    if (!id) throw new Error("No Part is open. Ask Will to open one.");
    return { id, root: realpathSync(p.parts.path(id)) };
  };
  const inside = (root: string, rel: string) => {
    const abs = resolve(root, rel);
    // The nearest existing ancestor, resolved: a symlinked folder can't lead outside the Part.
    let probe = abs;
    while (!existsSync(probe)) probe = resolve(probe, "..");
    const real = realpathSync(probe);
    if (real !== root && !real.startsWith(root + sep)) throw new Error(`Path "${rel}" is outside the Part`);
    return abs;
  };
  const notRunning = (id: string, rel: string) => {
    const busy = p.runs.activeFiles(id).find((u) => u.running && u.path === rel);
    if (busy) throw new Error(`${rel} is being used by op ${busy.opId}, which is running now. Change it after the op finishes.`);
  };
  const scratch = (id: string) => join(d.dataDir, "sandbox", id);
  const tool = <S extends z.ZodType>(name: string, description: string, schema: S, fn: (i: z.output<S>, conv: string) => Promise<unknown>): CopilotTool => ({
    name,
    description,
    schema,
    call: (input, ctx) => run(() => fn(parse(schema, input), ctx.conversationId)),
  });

  return [
    tool("part_ls", DESC.ls, z.object({ dir: z.string().optional().describe("Folder in the repo, e.g. gcode") }), async (i, conv) => {
      const { root } = need(conv, false);
      const prefix = i.dir ? `${repoPath(i.dir).replace(/\/$/, "")}/` : "";
      const files = (await git(root, ["ls-files", "--cached", "--others", "--exclude-standard"])).split("\n").filter((f) => f && f.startsWith(prefix));
      return { files: files.slice(0, 500), more: files.length > 500 ? files.length - 500 : undefined };
    }),
    tool("part_write_file", DESC.write, z.object({ path: z.string().min(1), content: z.string() }), async (i, conv) => {
      const { id, root } = need(conv, true);
      const rel = repoPath(i.path);
      if (Buffer.byteLength(i.content) > WRITE_MAX) throw new Error("Over 5 MB: generate it with a script (part_run) instead");
      notRunning(id, rel);
      const abs = inside(root, rel);
      const existed = existsSync(abs);
      mkdirSync(resolve(abs, ".."), { recursive: true });
      writeFileSync(abs, i.content);
      d.log?.("copilot", "part.file.write", { id, path: rel, bytes: Buffer.byteLength(i.content), existed });
      return { path: rel, bytes: Buffer.byteLength(i.content), created: !existed, note: "Not committed yet: part_git commit when the change is complete." };
    }),
    tool(
      "part_edit_file",
      DESC.edit,
      z.object({ path: z.string().min(1), old_string: z.string().min(1), new_string: z.string(), replace_all: z.boolean().optional() }),
      async (i, conv) => {
        const { id, root } = need(conv, true);
        const rel = repoPath(i.path);
        notRunning(id, rel);
        const abs = inside(root, rel);
        if (!existsSync(abs)) throw new Error(`No file ${rel}`);
        const text = readFileSync(abs, "utf8");
        const n = text.split(i.old_string).length - 1;
        if (n === 0) throw new Error(`old_string not found in ${rel}: read it again (read_part_file) and copy the text exactly`);
        if (n > 1 && !i.replace_all) throw new Error(`old_string occurs ${n} times in ${rel}: add context to make it unique, or set replace_all`);
        writeFileSync(abs, i.replace_all ? text.split(i.old_string).join(i.new_string) : text.replace(i.old_string, () => i.new_string));
        d.log?.("copilot", "part.file.edit", { id, path: rel, replaced: i.replace_all ? n : 1 });
        return { path: rel, replaced: i.replace_all ? n : 1, note: "Not committed yet." };
      },
    ),
    tool("part_run", DESC.run, z.object({ command: z.string().min(1).max(8000), timeout_sec: z.number().int().min(1).max(900).optional() }), async (i, conv) => {
      const { id, root } = need(conv, true);
      const why = await askReason(d.ask?.() ?? "never", i.command, root);
      const asked = why !== undefined;
      if (why) {
        if (!d.asks) throw new Error("This command needs Will's OK, and there's no way to ask here");
        d.log?.("copilot", "part.run.asked", { id, command: i.command.slice(0, 500), reason: why.reason, changed: why.changed.slice(0, 20) });
        const answer = await d.asks.request(conv, id, i.command, why);
        if (answer !== "run") {
          d.log?.("copilot", "part.run.declined", { id, answer });
          throw new Error(answer === "expired" ? "Will didn't answer within 10 minutes, so it didn't run. Ask him in the chat if it's still needed." : answer === "cancelled" ? "The request was withdrawn (the turn was stopped or set aside); it didn't run." : "Will said not to run it. Ask what he'd prefer, or do it another way.");
        }
      }
      const network = d.network?.() ?? true;
      mkdirSync(scratch(id), { recursive: true });
      d.log?.("copilot", "part.run", { id, command: i.command.slice(0, 500), asked, network });
      const r = await runSandboxed(root, realpathSync(scratch(id)), d.dataDir, i.command, i.timeout_sec ?? 120, network);
      const changed = (await git(root, ["status", "--porcelain"])).split("\n").filter(Boolean).slice(0, 50);
      return { ...r, ...(r.timedOut ? { note: `Killed after ${i.timeout_sec ?? 120} s` } : {}), network: network ? "on" : "off (Will's setting): installs and downloads fail", ...(asked ? { approvedByWill: true } : {}), uncommitted: changed };
    }),
    tool(
      "part_git",
      DESC.git,
      z.object({
        action: z.enum(["status", "diff", "log", "commit", "fetch", "pull", "push", "discard"]),
        message: z.string().max(2000).optional().describe("commit: what changed and why"),
        path: z.string().optional().describe("diff/log: limit to a path; discard: the path to restore"),
      }),
      async (i, conv) => {
        const write = !["status", "diff", "log", "fetch"].includes(i.action);
        const { id, root } = need(conv, write);
        const paths = i.path ? ["--", repoPath(i.path)] : [];
        switch (i.action) {
          case "status":
            return { branch: (await git(root, ["rev-parse", "--abbrev-ref", "HEAD"])).trim(), status: await git(root, ["status", "--short", "--branch"]) };
          case "diff":
            return { diff: clip(await git(root, ["diff", "HEAD", ...paths])) };
          case "log":
            return { log: await git(root, ["log", "--oneline", "-n", "20", ...paths]) };
          case "commit": {
            if (!i.message) throw new Error("commit needs a message: what changed and why");
            const r = await p.parts.commitWorking(id, `${i.message}\n\n(by the copilot)`);
            d.log?.("copilot", "part.commit", { id, commit: r.commit, files: r.files });
            return r.commit ? r : { note: "Nothing to commit" };
          }
          case "fetch":
            return p.parts.fetch(id);
          case "pull": {
            const r = await p.parts.pull(id);
            return { mode: r.mode, commits: r.updates.commits.length, files: r.updates.changedFiles, newProcessVersion: r.newVersion, processError: r.processError };
          }
          case "push": {
            const to = d.push?.() ?? "controller";
            if (to === "off") throw new Error("Will turned pushing off (Settings → Copilot → Safety). The commits stay local; tell him they're ready to push.");
            return p.parts.push(id, { upstream: to === "upstream" });
          }
          case "discard": {
            if (!i.path) throw new Error("discard needs a path");
            const rel = repoPath(i.path);
            notRunning(id, rel);
            const tracked = (await git(root, ["ls-files", "--", rel])).trim();
            if (tracked) await git(root, ["checkout", "HEAD", "--", rel]);
            else await git(root, ["clean", "-fdq", "--", rel]);
            return { restored: rel };
          }
        }
      },
    ),
    ...(d.jobFiles ? [partToMachine(d.jobFiles)] : []),
  ];

  function partToMachine(files: JobFiles): CopilotTool {
    return tool(
      "part_gcode_to_machine",
      DESC.toMachine,
      z.object({ path: z.string().min(1).describe("G-code file in the Part, e.g. gcode/main_board-01-isolation.nc"), sd: z.boolean().optional().describe("Also copy it to the SD card (default true)") }),
      async (i, conv) => {
        const { id, root } = need(conv, false);
        const rel = repoPath(i.path);
        if ((await git(root, ["status", "--porcelain", "--", rel])).trim()) throw new Error(`${rel} has uncommitted changes. Commit it (part_git commit) first, so the card gets the same file a run would.`);
        const commit = (await git(root, ["rev-parse", "HEAD"])).trim();
        const bytes = await p.parts.readAt(id, "HEAD", rel);
        const name = posix.basename(rel);
        const before = new Set(files.list().map((f) => f.id));
        const { file } = files.save(name, bytes.toString("utf8"));
        const older = files.list().filter((f) => f.name === file.name && f.id !== file.id).map((f) => ({ id: f.id, addedAt: new Date(f.addedAt).toISOString(), md5: f.md5 }));
        const sd = i.sd === false ? undefined : await files.upload(file.id);
        d.log?.("copilot", "part.file.toMachine", { id, path: rel, commit, md5: file.md5, library: file.id, sd: sd ? { path: sd.sdPath, sent: sd.sent } : undefined });
        return {
          path: rel,
          commit: commit.slice(0, 12),
          md5: file.md5,
          size: file.size,
          library: { id: file.id, name: file.name, added: !before.has(file.id) },
          sd: sd ? { path: sd.sdPath, sent: sd.sent, replaced: sd.replaced, note: sd.sent ? undefined : "The card already held exactly these bytes (MD5 match)." } : undefined,
          olderLibraryCopies: older.length ? older : undefined,
          stats: file.stats ? { estimatedSec: file.stats.estimatedSec, tools: file.stats.tools, warnings: file.stats.warnings } : undefined,
        };
      },
    );
  }
}

/**
 * "Only code it changed": a command runs without asking when it is one simple command (no ; && |
 * > ` $( ) that runs the Part's own code or reads files, and the Part's code is still Will's: no
 * code file differs from his last commit (the newest commit the copilot didn't write). Inline code
 * (`python -c`, `python -m` other than pytest) always asks, since the copilot wrote it.
 */
const LISTED = [
  /^uv run( |$)/,
  /^uv sync( |$)/,
  /^(\.venv\/bin\/)?python3?( |$)/,
  /^(uv run )?pytest( |$)/,
  /^git (status|diff|log|show)( |$)/,
  /^(ls|cat|head|tail|wc|grep|rg|find|file|du)( |$)/,
];

/** One simple command from the usual list, running files (not inline code). */
export function listedCommand(command: string): boolean {
  const c = command.trim();
  if (/[;&|<>`]|\$\(|\n/.test(c)) return false;
  if (/(^|\s)python3?\s+(-c|-m(?!\s+pytest\b))/.test(c) || /^uv run\s+(--\S+\s+)*-c\b/.test(c)) return false;
  return LISTED.some((r) => r.test(c));
}

/** Files that can run as code: what "the Part's code" means for "Only code it changed". */
const CODE_PATHS = ["*.py", "*.sh", "*.js", "*.mjs", "*.cjs", "*.ts", "pyproject.toml", "uv.lock", "requirements*.txt", "Makefile", "*.mk"];
/** The copilot's commits carry this line (part_git commit, process edits). */
const COPILOT_MARK = "(by the copilot)";

/**
 * Code files that differ from Will's last commit: the newest commit the copilot didn't write,
 * compared with the working copy (so the copilot's own commits and uncommitted edits count), plus
 * new untracked code files.
 */
export async function codeChangedByCopilot(root: string): Promise<string[]> {
  const base = (await git(root, ["log", "-1", "--format=%H", "--fixed-strings", "--invert-grep", `--grep=${COPILOT_MARK}`]).catch(() => "")).trim();
  const out = new Set<string>();
  if (base) for (const f of (await git(root, ["diff", "--name-only", base, "--", ...CODE_PATHS])).split("\n")) if (f) out.add(f);
  for (const f of (await git(root, ["ls-files", "--others", "--exclude-standard", "--", ...CODE_PATHS])).split("\n")) if (f) out.add(f);
  return [...out].sort();
}

/** Why part_run must ask first under this setting; undefined = it runs now. */
export async function askReason(mode: CodeAsk | "unlisted", command: string, root: string): Promise<{ reason: string; changed: string[] } | undefined> {
  if (mode === "never") return undefined;
  if (mode === "always") return { reason: "You asked to OK every command", changed: [] };
  if (!listedCommand(command)) return { reason: "The copilot wrote this command (not just running the Part's code)", changed: [] };
  const changed = await codeChangedByCopilot(root);
  if (changed.length) return { reason: "It runs code the copilot changed since your last commit", changed };
  return undefined;
}

export type CodeAnswer = "run" | "declined" | "expired" | "cancelled";

/** part_run commands waiting for Will's OK (shown in the Now bar). */
export class CodeAsks extends EventEmitter<{ changed: [CodeRunAsk[]] }> {
  private pending = new Map<string, { ask: CodeRunAsk; done: (a: CodeAnswer) => void; timer: ReturnType<typeof setTimeout> }>();
  constructor(private readonly ttlMs = 10 * 60_000) {
    super();
  }

  list(): CodeRunAsk[] {
    return [...this.pending.values()].map((p) => p.ask);
  }

  request(conversationId: string, partId: string, command: string, why: { reason: string; changed: string[] } = { reason: "", changed: [] }): Promise<CodeAnswer> {
    return new Promise((resolveAsk) => {
      const now = Date.now();
      const ask: CodeRunAsk = { id: randomUUID(), conversationId, partId, command, reason: why.reason, changed: why.changed.slice(0, 30), createdAt: now, expiresAt: now + this.ttlMs };
      const timer = setTimeout(() => this.settle(ask.id, "expired"), this.ttlMs);
      this.pending.set(ask.id, { ask, done: resolveAsk, timer });
      this.emit("changed", this.list());
    });
  }

  answer(id: string, run: boolean): boolean {
    return this.settle(id, run ? "run" : "declined");
  }

  /** Withdraw a conversation's asks (its turn was stopped, or Will set things aside). */
  cancelConversation(conversationId: string | undefined): number {
    let n = 0;
    for (const p of [...this.pending.values()]) if (conversationId === undefined || p.ask.conversationId === conversationId) n += this.settle(p.ask.id, "cancelled") ? 1 : 0;
    return n;
  }

  private settle(id: string, a: CodeAnswer): boolean {
    const p = this.pending.get(id);
    if (!p) return false;
    clearTimeout(p.timer);
    this.pending.delete(id);
    p.done(a);
    this.emit("changed", this.list());
    return true;
  }
}

/** WS wiring: broadcast the asks, take Will's answers, withdraw asks when a turn is stopped. */
export function registerCodeAsks(asks: CodeAsks, broadcast: (m: ServerMessage) => void, log?: (source: string, type: string, payload: unknown) => void): AppExtension {
  asks.on("changed", (list) => broadcast({ type: "codeAsks", asks: list }));
  return {
    onConnect(send) {
      send({ type: "codeAsks", asks: asks.list() });
    },
    async handle(m) {
      if (m.type === "codeAnswer") {
        if (asks.answer(m.id, m.run)) log?.("ui", m.run ? "part.run.approved" : "part.run.declined", { id: m.id });
        return true;
      }
      // the copilot's own handler also sees it
      if (m.type === "copilotCancel") asks.cancelConversation(m.conversationId);
      if (m.type === "runSetAside") asks.cancelConversation(undefined);
      return false;
    },
  };
}
