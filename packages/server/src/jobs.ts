import { EventEmitter } from "node:events";
import type { JobEstimate, JobState, MachineStatus } from "@spindlemate/protocol";
import type { CommandSource, MachineDriver } from "./driver.js";
import type { Library } from "./library.js";
import { OpenTopics, type NoticeEvents, type NoticeLevel } from "./notices.js";

export const SD_GCODE_DIR = "/sd/gcodes";

const ACTIVE: ReadonlySet<JobState["phase"]> = new Set(["uploading", "starting", "running", "paused", "toolchange"]);

const IDLE: JobState = { phase: "idle", path: undefined, libraryId: undefined, upload: undefined, message: undefined, startedAt: undefined, endedAt: undefined };

export interface JobEvents extends NoticeEvents {
  job: [JobState];
}

/** Toast topics: how the last job ended (failed, aborted, lost in a restart), and a waiting tool change. */
const ENDED = "job:ended";
const TOOLCHANGE = "job:toolchange";

/**
 * Job lifecycle on top of the driver: upload (md5-skip) -> play -> watch status.
 * Firmware silently ignores `play` when not homed, so we confirm the start by
 * watching for Run/progress within startTimeoutMs.
 */
/** Where the job state is kept so a restart knows which file the machine is playing. */
export interface JobMemory {
  load(): JobState | undefined;
  save(s: JobState): void;
}

export class JobService extends EventEmitter<JobEvents> {
  private s: JobState = IDLE;
  private startTimer: NodeJS.Timeout | undefined;
  /** The job that was active when the server last stopped, until the first status shows what became of it. */
  private before: JobState | undefined;
  /** A `play` someone else sent (a plan step, the console), so the job it starts keeps its file name. */
  private sentPlay: { path: string; at: number } | undefined;
  private topics = new OpenTopics((t) => this.emit("resolved", t));

  constructor(
    private driver: MachineDriver,
    private library: Library,
    private startTimeoutMs = 4000,
    private memory: JobMemory | undefined = undefined,
    /** A file's run-time estimate (analyze.ts estimateJob), for "time left". */
    private estimator: ((text: string) => JobEstimate) | undefined = undefined,
  ) {
    super();
    const saved = memory?.load();
    if (saved && ACTIVE.has(saved.phase)) this.before = saved;
    driver.on("status", (st) => this.onStatus(st));
    driver.on("sent", (line) => {
      const m = /^play\s+(\S.*)$/i.exec(line.trim());
      if (m && !this.busy()) this.sentPlay = { path: unescapePath(m[1]!.trim()), at: Date.now() };
    });
  }

  get state(): JobState {
    return this.s;
  }

  private set(patch: Partial<JobState>): void {
    this.s = { ...this.s, ...patch };
    this.changed();
  }

  private changed(): void {
    if (this.s.libraryId !== undefined && this.s.estimate === undefined) {
      const estimate = this.estimateFor(this.s.libraryId);
      if (estimate) this.s = { ...this.s, estimate };
    }
    this.memory?.save(this.s);
    this.emit("job", this.s);
    // a new job moves past how the last one ended; the tool change is over once the phase moves on
    if (ACTIVE.has(this.s.phase)) this.topics.resolve(ENDED);
    if (this.s.phase !== "toolchange") this.topics.resolve(TOOLCHANGE);
  }

  private notice(level: NoticeLevel, title: string, body: string | undefined, topic?: string): void {
    if (topic) this.topics.opened(topic);
    this.emit("notify", level, title, body, topic);
  }

  private estimates = new Map<string, JobEstimate | undefined>();

  private estimateFor(id: string): JobEstimate | undefined {
    if (!this.estimator) return undefined;
    if (!this.estimates.has(id)) {
      let e: JobEstimate | undefined;
      try {
        e = this.estimator(new TextDecoder().decode(this.library.bytes(id)));
      } catch {
        e = undefined;
      }
      this.estimates.set(id, e);
    }
    return this.estimates.get(id);
  }

  private busy(): boolean {
    return ACTIVE.has(this.s.phase);
  }

  /** A job is uploading, starting, running, paused or at a tool change. */
  get active(): boolean {
    return this.busy();
  }

  private assertCanStart(): void {
    if (this.busy()) throw new Error("A job is already active");
    const st = this.driver.lastStatus?.state;
    if (st !== "Idle") throw new Error(`Machine must be Idle to start a job (is ${st ?? "unknown"})`);
  }

  async runLibraryFile(id: string, source: CommandSource): Promise<void> {
    this.assertCanStart();
    const file = this.library.get(id);
    if (!file) throw new Error("File not found");
    const path = `${SD_GCODE_DIR}/${file.name}`;
    this.s = { ...IDLE, phase: "uploading", path, libraryId: id, upload: { sent: 0, total: file.size }, estimate: this.estimateFor(id) };
    this.emit("job", this.s);
    try {
      const { skipped } = await this.driver.upload(path, this.library.bytes(id), (sent, total) => this.set({ upload: { sent, total } }));
      if (skipped) this.set({ message: "Machine already has this file (MD5 match)" });
    } catch (e) {
      this.fail(`Upload failed: ${(e as Error).message}`);
      throw e;
    }
    await this.start(path, source);
  }

  async runSdFile(path: string, source: CommandSource): Promise<void> {
    this.assertCanStart();
    this.s = { ...IDLE, path };
    await this.start(path, source);
  }

  private async start(path: string, source: CommandSource): Promise<void> {
    this.set({ phase: "starting", upload: undefined });
    await this.driver.play(path, source);
    clearTimeout(this.startTimer);
    this.startTimer = setTimeout(() => {
      if (this.s.phase === "starting") this.fail("Machine did not start the job. Is it homed? (firmware ignores play when not homed)");
    }, this.startTimeoutMs);
  }

  async pause(source: CommandSource): Promise<void> {
    await this.driver.pauseJob(source);
  }
  async resume(source: CommandSource): Promise<void> {
    // At a manual tool change the firmware waits for M490.2 (or the front button); `resume` only
    // answers "Not suspended" there (Player::resume_command).
    if (this.driver.lastStatus?.state === "Tool") {
      await this.driver.command("M490.2", source);
      return;
    }
    // A feed hold (state Hold) ends with the realtime cycle start; `resume` only ends a `suspend` (Pause).
    if (this.driver.lastStatus?.state === "Hold") {
      this.driver.realtime("resume", source);
      return;
    }
    await this.driver.resumeJob(source);
  }
  async abort(source: CommandSource): Promise<void> {
    await this.driver.abortJob(source);
    if (this.busy()) {
      clearTimeout(this.startTimer);
      this.set({ phase: "aborted", endedAt: Date.now(), message: "Aborted" });
      this.notice("warning", "Job aborted", this.s.path, ENDED);
    }
  }

  /** The newest library file that uploads to this SD path (same name, or the same with _ for spaces). */
  private libraryIdFor(path: string): string | undefined {
    if (!path.startsWith(`${SD_GCODE_DIR}/`)) return undefined;
    const name = path.slice(SD_GCODE_DIR.length + 1);
    return this.library
      .list()
      .filter((f) => f.name === name || f.name.replace(/[ ?&!~]/g, "_") === name)
      .sort((a, b) => b.addedAt - a.addedAt)[0]?.id;
  }

  private fail(message: string): void {
    clearTimeout(this.startTimer);
    this.set({ phase: "failed", message, endedAt: Date.now() });
    this.notice("error", "Job failed", message, ENDED);
  }

  private onStatus(st: MachineStatus): void {
    const p = this.s.phase;
    // Adopt a job started elsewhere (e.g. Makera Studio) so progress still shows. A job this
    // server started before it restarted keeps its file name.
    if (p === "idle" || p === "done" || p === "failed" || p === "aborted") {
      const before = this.before;
      this.before = undefined;
      if (st.progress && (st.state === "Run" || st.state === "Hold" || st.state === "Pause" || st.state === "Tool")) {
        const startedAt = Date.now() - st.progress.elapsedSec * 1000;
        const sent = this.sentPlay && Date.now() - this.sentPlay.at < SENT_PLAY_MS ? this.sentPlay : undefined;
        this.sentPlay = undefined;
        this.s =
          before && before.phase !== "uploading"
            ? { ...before, phase: phaseFor(st.state), upload: undefined, message: undefined }
            : sent
              ? { ...IDLE, phase: phaseFor(st.state), path: sent.path, libraryId: this.libraryIdFor(sent.path), startedAt }
              : { ...IDLE, phase: phaseFor(st.state), startedAt, message: "Job started outside this server" };
        this.changed();
      } else if (before) {
        const name = before.path?.split("/").pop() ?? "The job";
        const msg = before.phase === "uploading" || before.phase === "starting" ? `${name} didn't start: the server restarted first` : `${name} ended while the server was restarting, so it couldn't see how`;
        this.s = { ...before, phase: "idle", upload: undefined, message: msg, endedAt: Date.now() };
        this.changed();
        this.notice("warning", "Job ended during a restart", msg, ENDED);
      }
      return;
    }
    if (p === "starting" && (st.state === "Run" || st.progress)) {
      clearTimeout(this.startTimer);
      this.set({ phase: "running", startedAt: Date.now(), message: undefined });
      return;
    }
    if (p === "running" || p === "paused" || p === "toolchange") {
      if (st.state === "Alarm") {
        this.fail(`Alarm during job (code ${st.haltReason ?? "?"})`);
        return;
      }
      if (st.state === "Idle" && !st.progress) {
        this.set({ phase: "done", endedAt: Date.now() });
        this.notice("success", "Job finished", this.s.path);
        return;
      }
      const next = phaseFor(st.state);
      if (next !== p) {
        this.set({ phase: next });
        if (next === "toolchange") this.notice("warning", "Tool change needed", `Tool ${st.tool?.extra[0] ?? st.tool?.number ?? "?"}`, TOOLCHANGE);
      }
    }
  }
}

/** How long after a `play` line a job that starts is taken to be that file's. */
const SENT_PLAY_MS = 30_000;

/** The firmware's path escapes (escapePath) back to characters. */
function unescapePath(p: string): string {
  return p.replace(/\x01/g, " ").replace(/\x02/g, "?").replace(/\x03/g, "&").replace(/\x04/g, "!").replace(/\x05/g, "~");
}

function phaseFor(state: MachineStatus["state"]): JobState["phase"] {
  if (state === "Tool") return "toolchange";
  if (state === "Hold" || state === "Pause") return "paused";
  return "running";
}

export { IDLE as IDLE_JOB };
