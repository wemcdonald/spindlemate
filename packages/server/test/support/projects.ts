import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HumanRequest, JobState, Plan, ProbeState, Run, ToolState, Vec3, WcsSlot, Offsets } from "@spindlemate/protocol";
import { IDLE_JOB } from "../../src/jobs.js";
import { createProjects, type Projects } from "../../src/projects/index.js";
import type { EngineJobs, EngineMachine, EnginePlans, MachineStateView, RunEngineDeps } from "../../src/projects/runs.js";
import type { PlanService } from "../../src/plans.js";
import type { Store } from "../../src/store.js";
import type { Library } from "../../src/library.js";

/** Jobs that "run" instantly: uploading -> starting -> running -> done (or failed). */
export class FakeJobs extends EventEmitter implements EngineJobs {
  state: JobState = IDLE_JOB;
  ran: string[] = [];
  failNext: string | undefined;
  private timer: NodeJS.Timeout | undefined;
  constructor(private library: Library) {
    super();
  }
  /** The test is over: a job still "running" must not reach a closed database. */
  end(): void {
    clearTimeout(this.timer);
  }
  private set(phase: JobState["phase"], message?: string) {
    this.state = { ...this.state, phase, message };
    this.emit("job", this.state);
  }
  async runLibraryFile(id: string): Promise<void> {
    const f = this.library.get(id);
    if (!f) throw new Error("File not found");
    this.ran.push(f.name);
    this.state = { ...IDLE_JOB, path: `/sd/gcodes/${f.name}`, libraryId: id };
    this.set("uploading");
    this.set("starting");
    const fail = this.failNext;
    this.failNext = undefined;
    this.timer = setTimeout(() => {
      if (fail) return this.set("failed", fail);
      this.set("running");
      this.timer = setTimeout(() => this.set("done"), 15);
    }, 10);
  }
  override on(event: string, fn: (...a: never[]) => void): this {
    return super.on(event, fn as (...a: unknown[]) => void);
  }
}

export interface MachineStateStub extends MachineStateView {
  tool: ToolState;
  probe: ProbeState;
}

export function machineStateStub(tool = 1): MachineStateStub {
  return {
    tool: { tool, tlo: undefined, toolMz: undefined, refMz: undefined, refMzTool: undefined, readAt: undefined },
    probe: { registered: false, which: undefined, alive: undefined, checkedAt: undefined, message: undefined },
  };
}

export function registerProbe(ms: MachineStateStub, ok = true): void {
  ms.tool.tool = 9999;
  ms.probe = { registered: true, which: "3d", alive: ok, checkedAt: Date.now(), message: ok ? undefined : "Probe dead or not set" };
}

export interface ProjectsRig {
  projects: Projects;
  ms: MachineStateStub;
  wcs: Record<string, Vec3>;
  cleanup: () => void;
}

export function projectsRig(o: {
  store: Store;
  plans: EnginePlans & { pending(): Plan[] };
  jobs: EngineJobs;
  library: Library;
  machine: EngineMachine;
  readWcs?: (w: WcsSlot) => Promise<Vec3 | undefined>;
  readOffsets?: () => Promise<Offsets>;
  wcsZShift?: (w: WcsSlot) => number | undefined;
  aiLockIdleMs?: number;
  aiMarksSteps?: () => boolean;
  accessories?: RunEngineDeps["accessories"];
}): ProjectsRig {
  const dir = mkdtempSync(join(tmpdir(), "mc-parts-"));
  const ms = machineStateStub();
  const wcs: Record<string, Vec3> = { G54: { x: -100, y: -100, z: -40 }, G55: { x: -140, y: -100, z: -56.265 } };
  const projects = createProjects({
    store: o.store,
    partsDir: dir,
    plans: o.plans,
    jobs: o.jobs,
    library: o.library,
    machine: o.machine,
    machineState: () => ms,
    readWcs: o.readWcs ?? (async (w) => (wcs[w] ? { ...wcs[w]! } : undefined)),
    ...(o.readOffsets ? { readOffsets: o.readOffsets } : {}),
    ...(o.wcsZShift ? { wcsZShift: o.wcsZShift } : {}),
    ...(o.aiLockIdleMs !== undefined ? { aiLockIdleMs: o.aiLockIdleMs } : {}),
    ...(o.aiMarksSteps ? { aiMarksSteps: o.aiMarksSteps } : {}),
    ...(o.accessories ? { accessories: o.accessories } : {}),
  });
  return {
    projects,
    ms,
    wcs,
    cleanup: () => {
      if (o.jobs instanceof FakeJobs) o.jobs.end();
      projects.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export interface HumanScript {
  /** Measurement values for a measure request. */
  measure?: (r: Extract<HumanRequest, { kind: "measure" }>) => Record<string, number>;
  /** Before starting an op (change tools, register the probe...). Return false to skip this tick. */
  beforeStart?: (r: Extract<HumanRequest, { kind: "start_op" }>) => void;
  /** Align request: "continue" or "done". Default: continue. */
  align?: (r: Extract<HumanRequest, { kind: "align" }>) => "continue" | "done";
  check?: (r: Extract<HumanRequest, { kind: "check" }>) => boolean;
  gateFailed?: (r: Extract<HumanRequest, { kind: "gate_failed" }>) => "retry" | "override" | "scrap" | "stop";
  /** Seen requests and confirm prompts, in order. */
  log?: string[];
}

/**
 * A scripted human at the machine: approves confirm prompts, ticks checklists, enters measurements,
 * approves adjustments, presses Start. Runs until the run is done (or `stop` is answered).
 */
export async function actAsHuman(p: Projects, plans: Pick<PlanService, "pending" | "continue" | "approve">, runId: string, s: HumanScript = {}, timeoutMs = 60_000): Promise<Run> {
  const end = Date.now() + timeoutMs;
  const log = s.log ?? [];
  let lastKey = "";
  for (;;) {
    if (Date.now() > end) throw new Error(`actAsHuman timed out; last: ${lastKey}; log tail: ${log.slice(-5).join(" | ")}`);
    const run = p.runs.get(runId)!;
    if (run.status === "done" || run.status === "aborted") return run;
    await p.runs.idle(runId);
    const paused = plans.pending().find((x) => x.status === "paused" && x.pause?.kind === "confirm");
    if (paused) {
      log.push(`confirm:${paused.title}#${paused.pause?.kind === "confirm" ? paused.pause.step : ""}`);
      plans.continue(paused.id);
      await new Promise((r) => setTimeout(r, 5));
      continue;
    }
    const proposed = plans.pending().find((x) => x.status === "proposed");
    if (proposed) {
      log.push(`approve:${proposed.title}`);
      await plans.approve(proposed.id);
      continue;
    }
    const req = p.runs.requests().find((r) => r.runId === runId);
    if (!req) {
      await new Promise((r) => setTimeout(r, 10));
      continue;
    }
    lastKey = `${req.kind}:${req.piece}:${req.opId}`;
    log.push(`${req.kind}:${req.piece}:${req.opId}`);
    switch (req.kind) {
      case "start_op":
        s.beforeStart?.(req);
        {
          const fresh = p.runs.requests().find((r) => r.runId === runId && r.kind === "start_op");
          if (fresh?.kind === "start_op" && fresh.blockedBy.length) {
            if (log.at(-2) !== `blocked:${fresh.blockedBy.join(";")}`) log.push(`blocked:${fresh.blockedBy.join(";")}`);
            await new Promise((r) => setTimeout(r, 20));
            break;
          }
        }
        {
          // Will reads the warnings (out of order, setup, work origin ...) and presses Start anyway
          const fresh = p.runs.requests().find((r) => r.runId === runId && r.kind === "start_op");
          if (fresh?.kind === "start_op" && fresh.warnings.length) log.push(`warned:${fresh.warnings.join(" | ")}`);
        }
        await p.runs.startOp(runId, req.piece, req.opId, "ui", { acknowledge: true });
        break;
      case "checklist":
        await p.runs.checklistDone(runId, req.piece, req.opId);
        break;
      case "measure":
        await p.runs.measure(runId, req.piece, req.opId, s.measure ? s.measure(req) : Object.fromEntries(req.features.map((f) => [f.name, f.nominal])));
        break;
      case "approve_adjust":
        log.push(`diff:${JSON.stringify(req.diff)}`);
        await p.runs.approveAdjust(runId, req.piece, req.opId);
        break;
      case "align":
        log.push(`align:${req.round}:${req.magnitude.toFixed(3)}:${req.instruction}`);
        if ((s.align?.(req) ?? "continue") === "continue") await p.runs.alignContinue(runId, req.piece, req.opId);
        else await p.runs.alignDone(runId, req.piece, req.opId);
        break;
      case "check":
        await p.runs.checkAnswer(runId, req.piece, req.opId, s.check?.(req) ?? true);
        break;
      case "gate_failed": {
        log.push(`failed:${req.failures.join(";")}`);
        const a = s.gateFailed?.(req) ?? "stop";
        if (a === "stop") return p.runs.get(runId)!;
        if (a === "retry") await p.runs.retry(runId, req.piece, req.opId);
        else if (a === "override") await p.runs.override(runId, req.piece, req.opId, "accepted by test");
        else await p.runs.scrapPiece(runId, req.piece, "test scrap");
        break;
      }
    }
  }
}
