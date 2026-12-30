/**
 * Parts / Process / Run module wiring. `createProjects` builds the stores, the run engine, the AI
 * lock and the per-part agents; main.ts plugs the result into the copilot, MCP and the WS app.
 */
import type { Plan, Process } from "@spindlemate/protocol";
import type { Store } from "../store.js";
import { AiLockService, sameHolder, type AiHolder } from "./aiLock.js";
import { PartAgents } from "./agents.js";
import { PartStore } from "./parts.js";
import { ProcessVersions } from "./process.js";
import { RunEngine, type EngineJobs, type EngineLibrary, type EngineMachine, type EnginePlans, type MachineStateView, type Preflight, type RunEngineDeps } from "./runs.js";

export interface ProjectsDeps {
  store: Store;
  partsDir: string;
  plans: EnginePlans & { pending(): Plan[] };
  jobs: EngineJobs;
  library: EngineLibrary;
  machine: EngineMachine;
  machineState: () => MachineStateView | undefined;
  readWcs: RunEngineDeps["readWcs"];
  wcsZShift?: RunEngineDeps["wcsZShift"];
  readOffsets?: RunEngineDeps["readOffsets"];
  onStatus?: (fn: () => void) => void;
  accessories?: RunEngineDeps["accessories"];
  preflight?: Preflight;
  aiMarksSteps?: () => boolean;
  aiLockIdleMs?: number;
  /** Copilot turn control, so switching parts cancels the previous agent's turn. */
  copilot?: { cancel(conversationId: string): void; busyConversations(): string[] };
}

export interface Projects {
  processes: ProcessVersions;
  parts: PartStore;
  runs: RunEngine;
  lock: AiLockService;
  agents: PartAgents;
  close(): void;
}

export function createProjects(d: ProjectsDeps): Projects {
  const log = (source: string, type: string, payload: unknown) => d.store.log(source, type, payload);
  const processes = new ProcessVersions(d.store.db);
  let runs: RunEngine | undefined;
  const parts = new PartStore({ dir: d.partsDir, processes, activeFiles: (id) => runs?.activeFiles(id) ?? [], log });
  runs = new RunEngine({
    store: d.store,
    processes,
    parts,
    plans: d.plans,
    jobs: d.jobs,
    library: d.library,
    machine: d.machine,
    machineState: d.machineState,
    readWcs: d.readWcs,
    ...(d.wcsZShift ? { wcsZShift: d.wcsZShift } : {}),
    ...(d.readOffsets ? { readOffsets: d.readOffsets } : {}),
    ...(d.preflight ? { preflight: d.preflight } : {}),
    ...(d.aiMarksSteps ? { aiMarksSteps: d.aiMarksSteps } : {}),
    ...(d.onStatus ? { onStatus: d.onStatus } : {}),
    ...(d.accessories ? { accessories: d.accessories } : {}),
  });
  // open runs follow a new version of their process (steps already done stay done)
  const engine = runs;
  parts.on("process", (proc: Process) => engine.followProcess(proc));
  let agents: PartAgents | undefined;
  /** The holder still has a plan proposed, running or paused: the lock must not expire under it. */
  const busy = (h: AiHolder): boolean =>
    [...d.plans.pending(), ...(d.plans.active ? [d.plans.active] : [])].some((p) => {
      if (h.kind === "mcp") return p.source === "mcp";
      return p.source === "copilot" && p.conversationId !== undefined && agents !== undefined && sameHolder(agents.holderFor(p.conversationId), h);
    });
  const lock = new AiLockService({ ...(d.aiLockIdleMs !== undefined ? { idleTimeoutMs: d.aiLockIdleMs } : {}), busy, log });
  agents = new PartAgents(d.store.db, {
    lock,
    partName: (id) => (parts.exists(id) ? parts.manifest(id).name : undefined),
    ...(d.copilot ? { cancel: (id: string) => d.copilot!.cancel(id), busyConversations: () => d.copilot!.busyConversations() } : {}),
  });
  return { processes, parts, runs, lock, agents, close: () => lock.close() };
}

export { AiLockService } from "./aiLock.js";
export { PartAgents } from "./agents.js";
export { PartStore } from "./parts.js";
export { ProcessVersions } from "./process.js";
export { RunEngine } from "./runs.js";
