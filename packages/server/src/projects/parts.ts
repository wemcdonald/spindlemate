/**
 * Part store: each Part is a git repo under PARTS_DIR/<slug> (data/parts by default).
 *
 * - Local parts are created by the controller (`git init`, scaffolded files).
 * - Imported parts are cloned from a URL or local path and track one upstream branch.
 * - The working copy is always on the local `controller` branch. The controller commits facts,
 *   notes and process edits there, and pushes it to origin/controller (never forced).
 * - fetch shows what a pull would bring (commits, changed files, active-run ops affected) before
 *   anything changes; pull fast-forwards when it can, merges otherwise (refused on conflicts),
 *   and refuses when the working copy is dirty or when it would change the file of a running op.
 *
 * All git work goes through the CLI with argument arrays (no shell); repo paths are validated
 * so nothing outside the part directory can be read.
 */
import { createHash, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync, appendFileSync, rmSync } from "node:fs";
import { basename, join, posix, resolve, sep } from "node:path";
import YAML from "yaml";
import { z } from "zod";
import { parseGcodeTools } from "@spindlemate/protocol";
import type { PartDetail, PartFact, PartFile, PartManifest, PartOrigin, PartSummary, PartUpdates, Process } from "@spindlemate/protocol";
import { CONTROLLER_BRANCH, git, gitMaybe, gitRaw } from "./git.js";
import { modelPlacementSchema, toModelPlacement } from "./model.js";
import { parseProcessYaml, processFiles, processToYaml, ProcessError, summaryOfProcess, type ProcessVersions } from "./process.js";

/** An op in an active run that uses a part file (for pull safety and the diff summary). */
export interface ActiveFileUse {
  runId: string;
  opId: string;
  path: string;
  /** The op is executing right now (its file must not change under it). */
  running: boolean;
}

export interface PartStoreOptions {
  dir: string;
  processes: ProcessVersions;
  activeFiles?: (partId: string) => ActiveFileUse[];
  log?: (source: string, type: string, payload: unknown) => void;
}

export interface PartStoreEvents {
  /** A part's files, commits or processes changed. */
  changed: [string];
  /** A new process version was registered (runs on the old version keep it until adopted). */
  process: [Process];
}

export interface PullResult {
  updates: PartUpdates;
  /** Latest process after the pull (undefined if process.yaml is missing or invalid). */
  process: Process | undefined;
  newVersion: boolean;
  /** How the pull was applied. */
  mode: "up_to_date" | "fast_forward" | "merge";
  processError: string | undefined;
}

const manifestSchema = z.object({
  name: z.string().min(1),
  slug: z.string().optional(),
  material: z.string().optional(),
  brief: z.string().optional(),
  decisions: z.string().optional(),
  process: z.string().optional(),
  gcode: z.union([z.string(), z.array(z.string())]).optional(),
});

const DEFAULTS = { brief: "PART.md", decisions: "decisions.md", process: "process.yaml", facts: "facts.md", gcode: ["gcode/**/*.nc", "**/*.nc", "**/*.gcode", "**/*.ngc", "**/*.tap"] };
const GCODE_EXT = /\.(nc|gcode|ngc|tap|cnc)$/i;
const CAD_EXT = /\.(step|stp|stl|glb|gltf|f3d|f3z|scad|dxf|3mf|obj|iges|igs|py|FCStd)$/i;
const DOC_EXT = /\.(md|txt|pdf|ya?ml|json|csv)$/i;
const IMG_EXT = /\.(png|jpe?g|gif|svg|webp|heic)$/i;
const MAX_FILES = 2000;

/** part.yaml `model:`, parsed on its own so a bad model entry doesn't hide the rest of the manifest. */
function manifestModel(raw: unknown): PartManifest["model"] {
  if (typeof raw !== "object" || raw === null || !("model" in raw)) return undefined;
  const p = modelPlacementSchema.safeParse((raw as { model: unknown }).model);
  return p.success ? toModelPlacement(p.data) : undefined;
}

export function slugify(s: string): string {
  const out = s
    .toLowerCase()
    .replace(/\.git$/, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return out || "part";
}

/** Validate a repo-relative path: no absolute paths, no `..`, no .git, no option-looking names. */
export function safeRepoPath(p: string): string {
  if (typeof p !== "string" || p.length === 0 || p.length > 1024 || p.includes("\0")) throw new Error("Invalid path");
  const norm = posix.normalize(p.replace(/\\/g, "/"));
  if (norm.startsWith("/") || norm === ".." || norm.startsWith("../") || norm.split("/").includes("..")) throw new Error(`Path "${p}" is outside the part`);
  if (norm.split("/").some((seg) => seg === ".git")) throw new Error("Paths inside .git are not readable");
  if (norm.startsWith("-")) throw new Error(`Invalid path "${p}"`);
  return norm === "." ? "" : norm;
}

export function globToRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === "*") {
      if (glob[i + 1] === "*") {
        if (glob[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 2;
        } else {
          re += ".*";
          i += 1;
        }
      } else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

const FACT_LINE = /^- (\S+) \[(copilot|ui|mcp|run)\](?: \(([^)]*)\))? (.*?)(?: <!-- fact:([\w-]+) -->)?\s*$/;

export function parseFacts(md: string): PartFact[] {
  const out: PartFact[] = [];
  for (const line of md.split(/\r?\n/)) {
    if (!line.startsWith("- ")) continue;
    const m = FACT_LINE.exec(line);
    if (m) {
      const ts = Date.parse(m[1]!);
      out.push({
        id: m[5] ?? createHash("md5").update(line).digest("hex").slice(0, 10),
        ts: Number.isFinite(ts) ? ts : 0,
        source: m[2] as PartFact["source"],
        tags: m[3] ? m[3].split(",").map((t) => t.trim()).filter(Boolean) : [],
        text: m[4]!.trim(),
      });
    } else {
      // Facts written by hand or by another agent: keep them, without metadata.
      out.push({ id: createHash("md5").update(line).digest("hex").slice(0, 10), ts: 0, source: "ui", tags: [], text: line.slice(2).trim() });
    }
  }
  return out;
}

function oneLine(s: string, max: number): string {
  return s.replace(/\s+/g, " ").replace(/<!--|-->/g, "").trim().slice(0, max);
}

/** Git repos as Parts. Methods for one part are serialized; different parts run concurrently. */
export class PartStore extends EventEmitter<PartStoreEvents> {
  readonly dir: string;
  private chains = new Map<string, Promise<unknown>>();
  private processErrors = new Map<string, string>();

  constructor(private o: PartStoreOptions) {
    super();
    mkdirSync(o.dir, { recursive: true });
    this.dir = realpathSync(o.dir);
  }

  // ---------- queries ----------

  exists(id: string): boolean {
    return this.validId(id) && existsSync(join(this.dir, id, ".git"));
  }

  async list(): Promise<PartSummary[]> {
    const ids = readdirSync(this.dir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && this.validId(d.name) && existsSync(join(this.dir, d.name, ".git")))
      .map((d) => d.name)
      .sort();
    const out: PartSummary[] = [];
    for (const id of ids) {
      try {
        out.push(await this.summary(id));
      } catch {
        /* skip broken repos */
      }
    }
    return out;
  }

  async summary(id: string): Promise<PartSummary> {
    const cwd = this.path(id);
    const manifest = this.manifest(id);
    const origin = await this.origin(id);
    const head = (await gitMaybe(cwd, ["rev-parse", "--verify", "-q", "HEAD"]))?.trim() || undefined;
    let behind = 0;
    let ahead = 0;
    if (origin.kind === "git" && head) {
      const up = `refs/remotes/origin/${origin.branch}`;
      if (await gitMaybe(cwd, ["rev-parse", "--verify", "-q", up])) behind = Number((await git(cwd, ["rev-list", "--count", `HEAD..${up}`])).trim()) || 0;
      const pushed = (await gitMaybe(cwd, ["rev-parse", "--verify", "-q", `refs/remotes/origin/${CONTROLLER_BRANCH}`])) ? `refs/remotes/origin/${CONTROLLER_BRANCH}` : up;
      if (await gitMaybe(cwd, ["rev-parse", "--verify", "-q", pushed])) ahead = Number((await git(cwd, ["rev-list", "--count", `${pushed}..HEAD`])).trim()) || 0;
    }
    const ct = head ? Number((await git(cwd, ["log", "-1", "--format=%ct"])).trim()) * 1000 : statSync(cwd).mtimeMs;
    return { id, slug: id, name: manifest.name, origin, head, behind, ahead, updatedAt: ct };
  }

  async detail(id: string): Promise<PartDetail> {
    const s = await this.summary(id);
    const manifest = this.manifest(id);
    await this.syncProcessQuiet(id);
    return {
      ...s,
      manifest,
      briefMarkdown: this.readText(id, manifest.brief ?? DEFAULTS.brief),
      decisionsMarkdown: this.readText(id, manifest.decisions ?? DEFAULTS.decisions),
      files: await this.files(id),
      facts: this.facts(id),
      processes: this.o.processes.forPart(id).map(summaryOfProcess),
    };
  }

  manifest(id: string): PartManifest {
    const text = this.readText(id, "part.yaml");
    let raw: unknown = {};
    if (text !== undefined) {
      try {
        raw = YAML.parse(text) ?? {};
      } catch {
        raw = {};
      }
    }
    const p = manifestSchema.safeParse(raw);
    const m = p.success ? p.data : { name: id };
    return {
      name: m.name,
      slug: id,
      material: "material" in m ? m.material : undefined,
      brief: "brief" in m ? m.brief : undefined,
      decisions: "decisions" in m ? m.decisions : undefined,
      process: "process" in m ? m.process : undefined,
      gcode: "gcode" in m && m.gcode !== undefined ? (Array.isArray(m.gcode) ? m.gcode : [m.gcode]) : undefined,
      model: manifestModel(raw),
    };
  }

  facts(id: string): PartFact[] {
    const md = this.readText(id, DEFAULTS.facts);
    return md ? parseFacts(md) : [];
  }

  /** The last process.yaml error for this part, if its latest commit has an invalid process. */
  processError(id: string): string | undefined {
    return this.processErrors.get(id);
  }

  async files(id: string): Promise<PartFile[]> {
    const cwd = this.path(id);
    const manifest = this.manifest(id);
    const globs = (manifest.gcode ?? DEFAULTS.gcode).map(globToRegExp);
    const list = (await git(cwd, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"])).split("\0").filter(Boolean).slice(0, MAX_FILES);
    const out: PartFile[] = [];
    for (const path of [...new Set(list)].sort()) {
      const abs = join(cwd, path);
      let size = 0;
      try {
        const st = statSync(abs);
        if (!st.isFile()) continue;
        size = st.size;
      } catch {
        continue; // deleted in the working copy
      }
      const kind: PartFile["kind"] = GCODE_EXT.test(path) || globs.some((g) => g.test(path)) ? "gcode" : CAD_EXT.test(path) ? "cad" : IMG_EXT.test(path) ? "image" : DOC_EXT.test(path) ? "doc" : "other";
      if (kind === "gcode") {
        const bytes = readFileSync(abs);
        out.push({ path, size, kind, md5: createHash("md5").update(bytes).digest("hex"), tools: parseGcodeTools(bytes.subarray(0, 65536).toString("utf8")) });
      } else out.push({ path, size, kind, md5: undefined });
    }
    return out;
  }

  /** File bytes at a commit (what a pinned process version runs). */
  async readAt(id: string, commit: string, path: string): Promise<Buffer> {
    const rel = safeRepoPath(path);
    if (!/^([0-9a-f]{7,40}|HEAD)$/.test(commit)) throw new Error(`Invalid commit "${commit}"`);
    try {
      return (await gitRaw(this.path(id), ["show", `${commit}:${rel}`])).stdout;
    } catch {
      throw new Error(`${rel} does not exist at commit ${commit.slice(0, 8)} of part ${id}`);
    }
  }

  /** File bytes from the working copy, resolved safely inside the part directory. */
  readWorking(id: string, path: string): Buffer {
    const rel = safeRepoPath(path);
    const root = this.path(id);
    const abs = resolve(root, rel);
    if (!existsSync(abs)) throw new Error(`No file ${rel} in part ${id}`);
    const real = realpathSync(abs);
    if (real !== root && !real.startsWith(root + sep)) throw new Error(`Path "${path}" is outside the part`);
    if (!statSync(real).isFile()) throw new Error(`${rel} is not a file`);
    return readFileSync(real);
  }

  // ---------- mutations ----------

  /** New controller-owned part: git init on the controller branch, scaffolded files, first commit. */
  create(name: string): Promise<PartDetail> {
    const clean = oneLine(name, 80);
    if (!clean) return Promise.reject(new Error("Give the part a name"));
    const id = this.uniqueId(slugify(clean));
    return this.serial(id, async () => {
      const cwd = join(this.dir, id);
      mkdirSync(join(cwd, "gcode"), { recursive: true });
      try {
        await git(cwd, ["init", "-q", "-b", CONTROLLER_BRANCH]);
        writeFileSync(join(cwd, "part.yaml"), YAML.stringify({ name: clean, slug: id, material: undefined }));
        writeFileSync(join(cwd, "PART.md"), briefTemplate(clean));
        writeFileSync(join(cwd, "decisions.md"), `# Design decisions: ${clean}\n\nWhy each feature is the way it is. Newest first.\n`);
        writeFileSync(join(cwd, "facts.md"), factsHeader(clean));
        writeFileSync(join(cwd, "process.yaml"), processTemplate(clean));
        writeFileSync(join(cwd, "gcode", ".gitkeep"), "");
        await git(cwd, ["add", "-A"]);
        await git(cwd, ["commit", "-q", "-m", `Create part ${clean}`]);
      } catch (e) {
        rmSync(cwd, { recursive: true, force: true });
        throw e;
      }
      this.o.log?.("server", "part.created", { id, name: clean });
      await this.syncProcessQuiet(id);
      this.emit("changed", id);
      return this.detail(id);
    });
  }

  /** Clone a git URL or local path into PARTS_DIR and track `branch` (default: the remote's HEAD). */
  import(url: string, branch: string | undefined): Promise<PartDetail> {
    const src = url.trim();
    if (!src || src.startsWith("-") || /[\0\n\r]/.test(src)) return Promise.reject(new Error("Invalid repository URL or path"));
    if (/^ext::/i.test(src)) return Promise.reject(new Error("ext:: URLs are not allowed"));
    if (branch !== undefined && !/^[\w][\w.\-/]{0,100}$/.test(branch)) return Promise.reject(new Error(`Invalid branch name "${branch}"`));
    const id = this.uniqueId(slugify(basename(src.replace(/[/\\]+$/, "")).replace(/\.git$/, "")));
    return this.serial(id, async () => {
      const cwd = join(this.dir, id);
      try {
        await git(this.dir, ["clone", "-q", "--origin", "origin", ...(branch ? ["--branch", branch] : []), "--", src, id], { timeoutMs: 300_000 });
        let track = branch;
        if (!track) {
          const head = (await gitMaybe(cwd, ["symbolic-ref", "-q", "--short", "refs/remotes/origin/HEAD"]))?.trim();
          track = head?.replace(/^origin\//, "") || (await git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
        }
        await git(cwd, ["config", "controller.upstream", track]);
        const hasRemoteController = !!(await gitMaybe(cwd, ["rev-parse", "--verify", "-q", `refs/remotes/origin/${CONTROLLER_BRANCH}`]));
        if (hasRemoteController && track !== CONTROLLER_BRANCH) await git(cwd, ["checkout", "-q", "-B", CONTROLLER_BRANCH, `refs/remotes/origin/${CONTROLLER_BRANCH}`]);
        else await git(cwd, ["checkout", "-q", "-B", CONTROLLER_BRANCH, `refs/remotes/origin/${track}`]);
        if (!existsSync(join(cwd, "part.yaml"))) {
          writeFileSync(join(cwd, "part.yaml"), YAML.stringify({ name: id, slug: id }));
          await git(cwd, ["add", "part.yaml"]);
          await git(cwd, ["commit", "-q", "-m", "Add part.yaml (controller)", "--", "part.yaml"]);
        }
      } catch (e) {
        rmSync(cwd, { recursive: true, force: true });
        throw e;
      }
      this.o.log?.("server", "part.imported", { id, url: src, branch });
      await this.syncProcessQuiet(id);
      this.emit("changed", id);
      return this.detail(id);
    });
  }

  /** `git fetch` and summarize what a pull would bring. Changes nothing in the working copy. */
  fetch(id: string): Promise<PartUpdates> {
    return this.serial(id, async () => {
      const origin = await this.mustGitOrigin(id);
      await git(this.path(id), ["fetch", "-q", "--prune", "origin"], { timeoutMs: 300_000 });
      const u = await this.updates(id, origin.branch);
      this.emit("changed", id);
      return u;
    });
  }

  /** Apply the fetched upstream commits. Refuses on a dirty working copy or a running op's file. */
  pull(id: string): Promise<PullResult> {
    return this.serial(id, async () => {
      const origin = await this.mustGitOrigin(id);
      const cwd = this.path(id);
      const dirty = (await git(cwd, ["status", "--porcelain"])).trim();
      if (dirty) throw new Error(`Part ${id} has uncommitted changes; commit or discard them before pulling:\n${dirty.split("\n").slice(0, 10).join("\n")}`);
      const updates = await this.updates(id, origin.branch);
      const running = updates.affectsOps.filter((a) => (this.o.activeFiles?.(id) ?? []).some((u) => u.running && u.runId === a.runId && u.opId === a.opId && u.path === a.path));
      if (running.length) {
        throw new Error(`Not pulling: ${running.map((r) => `${r.opId} (run ${r.runId.slice(0, 8)}) is running ${r.path}`).join("; ")}, and this pull changes it. Pull after the op finishes.`);
      }
      const up = `refs/remotes/origin/${origin.branch}`;
      let mode: PullResult["mode"] = "up_to_date";
      if (updates.commits.length > 0) {
        const isAncestor = await gitMaybe(cwd, ["merge-base", "--is-ancestor", "HEAD", up]);
        if (isAncestor !== undefined) {
          await git(cwd, ["merge", "-q", "--ff-only", up]);
          mode = "fast_forward";
        } else {
          try {
            await git(cwd, ["merge", "-q", "--no-ff", "--no-edit", "-m", `Merge origin/${origin.branch} into ${CONTROLLER_BRANCH}`, up]);
            mode = "merge";
          } catch (e) {
            await gitMaybe(cwd, ["merge", "--abort"]);
            throw new Error(`Pull would conflict with the controller's own commits (facts/process edits); resolve it in the part repo. ${(e as Error).message}`);
          }
        }
      }
      this.o.log?.("server", "part.pulled", { id, mode, commits: updates.commits.length, files: updates.changedFiles.length });
      const synced = await this.syncProcessQuiet(id);
      this.emit("changed", id);
      return { updates, process: synced.process, newVersion: synced.created, mode, processError: synced.error };
    });
  }

  /**
   * Push the controller branch to origin/controller. Never forced. `upstream`: also fast-forward the
   * Part's upstream branch (usually main) to it; refused when upstream has commits the controller
   * branch lacks (pull first).
   */
  push(id: string, opts: { upstream?: boolean } = {}): Promise<{ pushed: number; upstream?: string }> {
    return this.serial(id, async () => {
      const o = await this.mustGitOrigin(id);
      const before = (await this.summary(id)).ahead;
      try {
        await git(this.path(id), ["push", "-q", "origin", `refs/heads/${CONTROLLER_BRANCH}:refs/heads/${CONTROLLER_BRANCH}`], { timeoutMs: 300_000 });
      } catch (e) {
        throw new Error(`Push of the ${CONTROLLER_BRANCH} branch was refused (it is never forced): ${(e as Error).message}`);
      }
      await gitMaybe(this.path(id), ["fetch", "-q", "origin", CONTROLLER_BRANCH]);
      let upstream: string | undefined;
      if (opts.upstream && o.branch !== CONTROLLER_BRANCH) {
        try {
          await git(this.path(id), ["push", "-q", "origin", `refs/heads/${CONTROLLER_BRANCH}:refs/heads/${o.branch}`], { timeoutMs: 300_000 });
        } catch (e) {
          throw new Error(`Pushed ${CONTROLLER_BRANCH}, but ${o.branch} wasn't updated: it has commits ${CONTROLLER_BRANCH} doesn't (pull first; never forced). ${(e as Error).message}`);
        }
        await gitMaybe(this.path(id), ["fetch", "-q", "origin", o.branch]);
        upstream = o.branch;
      }
      this.o.log?.("server", "part.pushed", { id, commits: before, upstream });
      this.emit("changed", id);
      return upstream ? { pushed: before, upstream } : { pushed: before };
    });
  }

  /** Append a learned fact to facts.md and commit it on the controller branch. */
  addFact(id: string, text: string, tags: string[], source: PartFact["source"]): Promise<PartFact> {
    const body = oneLine(text, 1000);
    if (!body) return Promise.reject(new Error("Empty fact"));
    const cleanTags = tags.map((t) => t.trim().replace(/[^\w:.\-/]/g, "_").slice(0, 40)).filter(Boolean).slice(0, 12);
    return this.serial(id, async () => {
      const cwd = this.path(id);
      const fact: PartFact = { id: randomBytes(5).toString("hex"), ts: Date.now(), text: body, tags: cleanTags, source };
      const file = join(cwd, DEFAULTS.facts);
      if (!existsSync(file)) writeFileSync(file, factsHeader(this.manifest(id).name));
      const prev = readFileSync(file, "utf8");
      const line = `- ${new Date(fact.ts).toISOString()} [${source}]${cleanTags.length ? ` (${cleanTags.join(", ")})` : ""} ${body} <!-- fact:${fact.id} -->\n`;
      appendFileSync(file, prev.endsWith("\n") || prev.length === 0 ? line : `\n${line}`);
      await git(cwd, ["add", "--", DEFAULTS.facts]);
      await git(cwd, ["commit", "-q", "-m", `fact: ${body.slice(0, 72)}`, "--", DEFAULTS.facts]);
      this.o.log?.(source === "run" ? "server" : source, "part.fact", { id, fact });
      this.emit("changed", id);
      return fact;
    });
  }

  /** Write files (repo paths) and commit them on the controller branch; re-registers the process. */
  commitFiles(id: string, files: Record<string, string | Uint8Array>, message: string): Promise<{ commit: string | undefined }> {
    return this.serial(id, async () => {
      const cwd = this.path(id);
      const rels = Object.keys(files).map(safeRepoPath);
      if (!rels.length) return { commit: undefined };
      for (const [path, body] of Object.entries(files)) {
        const rel = safeRepoPath(path);
        const abs = resolve(cwd, rel);
        mkdirSync(resolve(abs, ".."), { recursive: true });
        writeFileSync(abs, body);
      }
      await git(cwd, ["add", "--", ...rels]);
      const staged = (await git(cwd, ["diff", "--cached", "--name-only", "--", ...rels])).trim();
      if (!staged) return { commit: undefined };
      await git(cwd, ["commit", "-q", "-m", oneLine(message, 200) || "controller: update files", "--", ...rels]);
      await this.syncProcessQuiet(id);
      this.emit("changed", id);
      return { commit: (await git(cwd, ["rev-parse", "HEAD"])).trim() };
    });
  }

  /**
   * Commit every change in the working copy (edits, new files, deletions) on the controller branch,
   * e.g. after the copilot edited files or ran a script; re-registers the process. Refuses when the
   * change touches the file of a running op.
   */
  commitWorking(id: string, message: string): Promise<{ commit: string | undefined; files: string[] }> {
    return this.serial(id, async () => {
      const cwd = this.path(id);
      const branch = (await git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
      if (branch !== CONTROLLER_BRANCH) throw new Error(`Part ${id} is on branch ${branch}, not ${CONTROLLER_BRANCH}: not committing`);
      await git(cwd, ["add", "-A"]);
      const files = (await git(cwd, ["diff", "--cached", "--name-only"])).split("\n").filter(Boolean);
      if (!files.length) return { commit: undefined, files };
      const busy = (this.o.activeFiles?.(id) ?? []).filter((u) => u.running && files.includes(u.path));
      if (busy.length) {
        await git(cwd, ["reset", "-q"]);
        throw new Error(`Not committing: ${busy.map((b) => `${b.path} is running (op ${b.opId})`).join("; ")}. Commit after the op finishes.`);
      }
      await git(cwd, ["commit", "-q", "-m", message.trim().slice(0, 2000) || "controller: update files"]);
      await this.syncProcessQuiet(id);
      this.emit("changed", id);
      return { commit: (await git(cwd, ["rev-parse", "HEAD"])).trim(), files };
    });
  }

  /** Write process.yaml from a Process (validated), commit it, register the new version. */
  saveProcess(p: Process, by: "ui" | "copilot" | "mcp" = "ui"): Promise<Process> {
    const id = p.partId;
    if (!id) return Promise.reject(new Error("Process has no part"));
    return this.serial(id, async () => {
      const yaml = processToYaml(p);
      parseProcessYaml(yaml, id); // validate the round trip before touching the repo
      const rel = safeRepoPath(this.manifest(id).process ?? DEFAULTS.process);
      const cwd = this.path(id);
      writeFileSync(join(cwd, rel), yaml);
      await git(cwd, ["add", "--", rel]);
      const staged = (await git(cwd, ["diff", "--cached", "--name-only", "--", rel])).trim();
      if (staged) await git(cwd, ["commit", "-q", "-m", `process: edit ${p.name}${by === "ui" ? "" : ` (by the ${by === "mcp" ? "MCP client" : "copilot"})`}`, "--", rel]);
      const synced = await this.syncProcess(id);
      this.o.log?.(by === "ui" ? "server" : by, "process.saved", { id: synced.process.id, version: synced.process.version, created: synced.created, by });
      this.emit("changed", id);
      return synced.process;
    });
  }

  /**
   * Parse process.yaml at HEAD and register it (new version if it or any file it uses changed).
   * Throws ProcessError when it is invalid.
   */
  async syncProcess(id: string): Promise<{ process: Process; created: boolean }> {
    const cwd = this.path(id);
    const head = (await git(cwd, ["rev-parse", "HEAD"])).trim();
    const rel = safeRepoPath(this.manifest(id).process ?? DEFAULTS.process);
    let text: string;
    try {
      text = (await gitRaw(cwd, ["show", `${head}:${rel}`])).stdout.toString("utf8");
    } catch {
      throw new ProcessError(`${rel} is not committed in part ${id}`, [`${rel} missing`]);
    }
    const parsed = parseProcessYaml(text, id);
    const files: Record<string, string> = {};
    const missing: string[] = [];
    for (const f of processFiles(parsed)) {
      try {
        files[f.path] = createHash("md5").update(await this.readAt(id, head, f.path)).digest("hex");
      } catch {
        missing.push(`${f.opId}: file ${f.path} is not in the repo at ${head.slice(0, 8)}`);
      }
    }
    if (missing.length) throw new ProcessError(`process.yaml refers to missing files:\n${missing.map((m) => `- ${m}`).join("\n")}`, missing);
    const r = this.o.processes.record(parsed, { commit: head, files });
    if (r.created) this.emit("process", r.process);
    return r;
  }

  private async syncProcessQuiet(id: string): Promise<{ process: Process | undefined; created: boolean; error: string | undefined }> {
    try {
      const r = await this.syncProcess(id);
      this.processErrors.delete(id);
      return { process: r.process, created: r.created, error: undefined };
    } catch (e) {
      const msg = (e as Error).message;
      this.processErrors.set(id, msg);
      return { process: this.o.processes.forPart(id)[0], created: false, error: msg };
    }
  }

  // ---------- helpers ----------

  private async updates(id: string, branch: string): Promise<PartUpdates> {
    const cwd = this.path(id);
    const up = `refs/remotes/origin/${branch}`;
    if (!(await gitMaybe(cwd, ["rev-parse", "--verify", "-q", up]))) return { partId: id, commits: [], changedFiles: [], affectsOps: [] };
    const log = await git(cwd, ["log", "--format=%H%x1f%s%x1f%an%x1f%ct%x1e", `HEAD..${up}`]);
    const commits = log
      .split("\x1e")
      .map((r) => r.trim())
      .filter(Boolean)
      .map((r) => {
        const [sha = "", subject = "", author = "", ct = "0"] = r.split("\x1f");
        return { sha, subject, author, ts: Number(ct) * 1000 };
      });
    const changedFiles: PartUpdates["changedFiles"] = [];
    if (commits.length) {
      const diff = await git(cwd, ["diff", "--name-status", "-z", "--no-renames", `HEAD...${up}`]);
      const toks = diff.split("\0").filter((t) => t !== "");
      for (let i = 0; i + 1 < toks.length; i += 2) {
        const st = toks[i]!;
        const path = toks[i + 1]!;
        changedFiles.push({ path, change: st.startsWith("A") ? "added" : st.startsWith("D") ? "deleted" : "modified" });
      }
    }
    const changed = new Set(changedFiles.map((f) => f.path));
    const affectsOps = (this.o.activeFiles?.(id) ?? []).filter((u) => changed.has(u.path)).map((u) => ({ runId: u.runId, opId: u.opId, path: u.path }));
    return { partId: id, commits, changedFiles, affectsOps };
  }

  private async origin(id: string): Promise<PartOrigin> {
    const cwd = this.path(id);
    const url = (await gitMaybe(cwd, ["config", "--get", "remote.origin.url"]))?.trim();
    if (!url) return { kind: "local" };
    const branch = (await gitMaybe(cwd, ["config", "--get", "controller.upstream"]))?.trim() || "main";
    return { kind: "git", url, branch };
  }

  private async mustGitOrigin(id: string): Promise<{ url: string; branch: string }> {
    const o = await this.origin(id);
    if (o.kind !== "git") throw new Error(`Part ${id} is a local part with no remote to fetch from or push to`);
    return o;
  }

  private readText(id: string, rel: string): string | undefined {
    try {
      return this.readWorking(id, rel).toString("utf8");
    } catch {
      return undefined;
    }
  }

  private validId(id: string): boolean {
    return /^[a-z0-9][a-z0-9-]{0,63}$/.test(id);
  }

  path(id: string): string {
    if (!this.validId(id)) throw new Error(`Invalid part id "${id}"`);
    const p = join(this.dir, id);
    if (!existsSync(join(p, ".git"))) throw new Error(`No part ${id}`);
    return p;
  }

  private uniqueId(base: string): string {
    let id = base;
    for (let n = 2; existsSync(join(this.dir, id)); n++) id = `${base.slice(0, 44)}-${n}`;
    return id;
  }

  private serial<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(id) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.catch(() => undefined);
    this.chains.set(id, tail);
    void tail.then(() => {
      if (this.chains.get(id) === tail) this.chains.delete(id);
    });
    return next;
  }
}

function briefTemplate(name: string): string {
  return `# ${name}

## What it is for
(Where it goes, what it mates with.)

## Material and stock

## Critical dimensions and tolerances
| Feature | Nominal | Tolerance | Why |
|---|---|---|---|

## Datums

## What must not go wrong
`;
}

function factsHeader(name: string): string {
  return `# Learned facts: ${name}\n\nWritten back by the controller after runs (tool biases, fixture quirks). One per line.\n\n`;
}

function processTemplate(name: string): string {
  return processToYaml({
    id: "main",
    partId: undefined,
    name,
    version: 0,
    setups: [{ id: "setup1", name: "Setup 1", fixtureId: undefined, wcs: "G54", stock: undefined, clearanceZ: undefined, model: undefined }],
    ops: [{ id: "op10", label: "Step 1", title: "Set up the stock", kind: "manual", setupId: "setup1", requires: [], passIf: [], notes: undefined, checklist: ["Clamp the stock", "Check the probe and tool"] }],
  });
}
