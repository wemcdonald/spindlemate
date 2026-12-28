import { EventEmitter } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ConnectionState, Diagnose, MachineStatus, Plan, SafetySnapshot, StepInput, StepVerdict, Vec3 } from "@spindlemate/protocol";
import { DEFAULT_SAFETY_CONFIG } from "@spindlemate/protocol";
import type { CommandSource } from "../../src/driver.js";
import { PlanService, type Classifier, type PlanDriver } from "../../src/plans.js";
import { Store } from "../../src/store.js";
import { Library } from "../../src/library.js";
import { parseProbeLine as parseProbe } from "@spindlemate/protocol";
import type { ToolDeps } from "../../src/copilot/tools.js";
import type { ImageInput } from "../../src/copilot/images.js";
import type { NativeMessage, Provider, ToolCall, ToolResult, TurnRequest, TurnResponse } from "../../src/copilot/provider.js";

/** Scripted driver (same pattern as plans.test.ts): motion lines move instantly, probes report PRB. */
export class ScriptedDriver extends EventEmitter implements PlanDriver {
  connection: ConnectionState = "connected";
  lastStatus: MachineStatus | undefined;
  statusAt: number | undefined = Date.now();
  lastDiagnose: Diagnose | undefined;
  sent: string[] = [];
  pos: Vec3 = { x: -1, y: -1, z: -1 };
  state = "Idle";
  haltReason: number | undefined;
  probeZ: number | undefined = -50;
  private timer: NodeJS.Timeout;

  constructor() {
    super();
    this.publish();
    this.timer = setInterval(() => this.publish(), 10);
  }
  stop() {
    clearInterval(this.timer);
  }
  publish() {
    this.lastStatus = { state: this.state, mpos: { ...this.pos, a: undefined }, wpos: { ...this.pos, a: undefined }, haltReason: this.haltReason, tool: { number: 1, tlo: -12.5, extra: [] } } as unknown as MachineStatus;
    if (this.connection !== "stale") this.statusAt = Date.now();
    this.emit("status", this.lastStatus);
  }
  async command(line: string, _source: CommandSource): Promise<string[]> {
    this.sent.push(line);
    if (line === "M400") return ["ok"];
    if (/G38/.test(line)) {
      if (this.probeZ === undefined) {
        this.state = "Alarm";
        this.haltReason = 3;
        return [];
      }
      this.pos = { ...this.pos, z: this.probeZ };
      this.emit("text", `[PRB:${this.pos.x.toFixed(3)},${this.pos.y.toFixed(3)},${this.probeZ.toFixed(3)}:1]`);
      return ["ok"];
    }
    const m = /Z(-?[\d.]+)/.exec(line);
    if (m && /G0|G1/.test(line)) this.pos = { ...this.pos, z: Number(m[1]) };
    return ["ok"];
  }
  realtime(action: "hold" | "resume" | "reset"): void {
    if (action === "hold") this.state = "Hold";
    if (action === "resume" || action === "reset") this.state = "Idle";
  }
  async abortJob(): Promise<void> {}
  override on(event: string, fn: (...a: never[]) => void): this {
    return super.on(event, fn as (...a: unknown[]) => void);
  }
}

/** Test classifier: Z below -1 or a probe = confirm; "BLOCK" or "config-set" = blocked; else auto. */
export const testClassifier: Classifier = {
  plan(snap, steps, config) {
    const v = steps.map((s) => this.step(snap, s, config));
    return { steps: v, verdict: v.some((x) => x.verdict === "blocked") ? "blocked" : v.some((x) => x.verdict === "confirm") ? "confirm" : "auto" };
  },
  step(snap: SafetySnapshot, step: StepInput): StepVerdict {
    const text = step.gcode.join(" ");
    if (/BLOCK|config-set/.test(text)) return { verdict: "blocked", categories: ["denylisted"], reasons: ["config-set is denylisted"], predictedEnd: undefined };
    if (/G38/.test(text)) return { verdict: "confirm", categories: ["probe"], reasons: ["probe"], predictedEnd: undefined };
    const m = /Z(-?[\d.]+)/.exec(text);
    if (!m) return { verdict: "auto", categories: ["read"], reasons: [], predictedEnd: undefined };
    const z = Number(m[1]);
    const end = snap.mpos ? { ...snap.mpos, z } : undefined;
    return z < -1 ? { verdict: "confirm", categories: ["z_down"], reasons: ["down"], predictedEnd: end } : { verdict: "auto", categories: ["z_up"], reasons: [], predictedEnd: end };
  },
  prompt(step) {
    return `Confirm: ${step.description}?`;
  },
};

export interface Rig {
  driver: ScriptedDriver;
  store: Store;
  library: Library;
  plans: PlanService;
  toolDeps: ToolDeps;
  approvalMode: () => Plan["mode"];
  cleanup: () => void;
}

export function rig(opts: { mode?: Plan["mode"]; store?: Store; readOffsets?: () => Promise<object | undefined> } = {}): Rig {
  const driver = new ScriptedDriver();
  const store = opts.store ?? new Store(":memory:");
  const library = new Library(store.db, mkdtempSync(join(tmpdir(), "mc-lib-")), () => ({ lines: 3, bounds: undefined, estimatedSec: 42, tools: [1], wcs: ["G54"], spindleMax: 12000, warnings: 0, errors: 0 }));
  const mode: Plan["mode"] = opts.mode ?? "plan_with_checkpoints";
  const plans = new PlanService({
    driver,
    store,
    classifier: testClassifier,
    safety: () => DEFAULT_SAFETY_CONFIG,
    approvalMode: () => mode,
    snapshot: async () => ({ mpos: { ...driver.pos }, homed: true, activeWcs: "G54", wcsOffsets: {}, toolOffsetZ: 0, state: driver.state, tool: 9999, probe: { registered: true, alive: true } }),
    parseProbe,
    idleTimeoutMs: 2000,
  });
  const toolDeps: ToolDeps = {
    machine: driver,
    store,
    library,
    plans,
    listSdFiles: async (dir) => [{ name: `${dir.length}.nc`, isDir: false, size: 10, modified: "20261129120000" }],
    ...(opts.readOffsets ? { readOffsets: opts.readOffsets } : {}),
  };
  return {
    driver,
    store,
    library,
    plans,
    toolDeps,
    approvalMode: () => mode,
    cleanup: () => {
      driver.stop();
      if (!opts.store) store.close();
    },
  };
}

// ---------------------------------------------------------------------------
// Stub provider: replays scripted model turns, records every request.
// ---------------------------------------------------------------------------

export type StubUser = { role: "user"; text: string; context: string | undefined; images?: ImageInput[] };
export type StubAssistant = { role: "assistant"; text: string; calls: ToolCall[] };
export type StubTool = { role: "tool"; results: ToolResult[] };
export type StubMsg = StubUser | StubAssistant | StubTool;

export type ScriptStep = (req: TurnRequest) => Partial<Pick<TurnResponse, "text" | "toolCalls" | "stop" | "stopDetail" | "compacted">>;

export const say = (text: string): ScriptStep => () => ({ text });
export const call = (name: string, input: unknown, text = ""): ScriptStep => () => ({ text, toolCalls: [{ id: `tu_${Math.random().toString(36).slice(2, 8)}`, name, input }] });

export class StubProvider implements Provider {
  requests: { history: StubMsg[]; system: string; tools: string[] }[] = [];
  constructor(
    public script: ScriptStep[] = [],
    readonly id = "stub:model",
  ) {}
  userMessage(text: string, context: string | undefined, images: readonly ImageInput[] = []): NativeMessage[] {
    return [{ role: "user", text, context, ...(images.length ? { images: [...images] } : {}) } satisfies StubUser];
  }
  toolResults(results: ToolResult[]): NativeMessage[] {
    return [{ role: "tool", results } satisfies StubTool];
  }
  async turn(req: TurnRequest): Promise<TurnResponse> {
    this.requests.push({ history: structuredClone(req.history) as StubMsg[], system: req.system, tools: req.tools.map((t) => t.name) });
    const step = this.script.shift();
    if (!step) throw new Error("StubProvider: script exhausted");
    const r = step(req);
    const text = r.text ?? "";
    if (text) req.onText(text);
    const toolCalls = r.toolCalls ?? [];
    return { assistant: [{ role: "assistant", text, calls: toolCalls } satisfies StubAssistant], text, toolCalls, stop: r.stop ?? (toolCalls.length ? "tool_use" : "end_turn"), stopDetail: r.stopDetail, compacted: r.compacted };
  }
}

export async function until(fn: () => boolean, ms = 4000) {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error("timeout");
    await new Promise((r) => setTimeout(r, 5));
  }
}
