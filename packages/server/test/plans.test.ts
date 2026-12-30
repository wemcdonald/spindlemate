import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it } from "vitest";
import type { ConnectionState, MachineStatus, Plan, PlanInput, SafetyConfig, SafetySnapshot, StepInput, StepVerdict, Vec3 } from "@spindlemate/protocol";
import { DEFAULT_SAFETY_CONFIG } from "@spindlemate/protocol";
import type { CommandSource } from "../src/driver.js";
import { PlanService, PROPOSAL_TTL_MS, type Classifier, type PlanDriver } from "../src/plans.js";
import { Store } from "../src/store.js";

/** Scripted driver: motion lines move instantly-ish; tests can inject alarms, holds, link loss. */
class ScriptedDriver extends EventEmitter implements PlanDriver {
  connection: ConnectionState = "connected";
  lastStatus: MachineStatus | undefined;
  statusAt: number | undefined = Date.now();
  sent: string[] = [];
  realtimes: string[] = [];
  pos: Vec3 = { x: -1, y: -1, z: -1 };
  state = "Idle";
  haltReason: number | undefined;
  /** Status S: and F: fields (rpm, feed now). */
  rpm = 0;
  feedNow = 0;
  /** Status P: field (a file playing). */
  progress: { lines: number; percent: number; elapsedSec: number; extra: number[] } | undefined;
  /** Next probe outcome. */
  probeZ: number | undefined = -50;
  /** Offset added to the next motion endpoint (simulates deviation). */
  skew = 0;
  onLine: ((line: string) => void) | undefined;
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
    this.lastStatus = {
      state: this.state,
      mpos: { ...this.pos, a: 0 },
      wpos: { ...this.pos, a: 0 },
      haltReason: this.haltReason,
      progress: this.progress,
      spindle: { current: this.rpm, target: this.rpm, overridePct: 100, extra: [] },
      feed: { current: this.feedNow, target: 2000, overridePct: 100 },
    } as unknown as MachineStatus;
    if (this.connection !== "stale") this.statusAt = Date.now();
    this.emit("status", this.lastStatus);
  }
  async command(line: string, _source: CommandSource): Promise<string[]> {
    this.sent.push(line);
    this.onLine?.(line);
    if (line === "M400") return ["ok"];
    const m = /Z(-?[\d.]+)/.exec(line);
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
    if (m && /G0|G1/.test(line)) this.pos = { ...this.pos, z: Number(m[1]) + this.skew };
    return ["ok"];
  }
  /** Delay before a resume takes effect (the status keeps saying Hold meanwhile). */
  resumeDelayMs = 0;
  /** State a resume returns to (Run while a file plays). */
  resumeTo = "Idle";
  realtime(action: "hold" | "resume" | "reset"): void {
    this.realtimes.push(action);
    if (action === "hold") this.state = "Hold";
    if (action === "reset") this.state = "Idle";
    if (action === "resume") {
      if (this.resumeDelayMs > 0) setTimeout(() => (this.state = this.resumeTo), this.resumeDelayMs);
      else this.state = this.resumeTo;
    }
  }
  async abortJob(): Promise<void> {
    this.sent.push("abort");
  }
  override on(event: string, fn: (...a: never[]) => void): this {
    return super.on(event, fn as (...a: unknown[]) => void);
  }
}

/** Test classifier: Z target below -1 = confirm; "BLOCK" = blocked; else auto. Predicts Z from the line. */
const classifier: Classifier = {
  plan(snap, steps, config) {
    const v = steps.map((s) => this.step(snap, s, config));
    return { steps: v, verdict: v.some((x) => x.verdict === "blocked") ? "blocked" : v.some((x) => x.verdict === "confirm") ? "confirm" : "auto" };
  },
  step(snap: SafetySnapshot, step: StepInput): StepVerdict {
    const text = step.gcode.join(" ");
    if (text.includes("BLOCK")) return { verdict: "blocked", categories: ["denylisted"], reasons: ["denylisted command"], predictedEnd: undefined };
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

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

function setup(mode: Plan["mode"] = "plan_with_checkpoints", extra: { idleTimeoutMs?: number; jobStartTimeoutMs?: number; linkGraceMs?: number; safety?: () => SafetyConfig; snap?: () => Partial<SafetySnapshot> } = {}) {
  const driver = new ScriptedDriver();
  const store = new Store(":memory:");
  cleanups.push(() => driver.stop(), () => store.close());
  const svc = new PlanService({
    driver,
    store,
    classifier,
    safety: extra.safety ?? (() => DEFAULT_SAFETY_CONFIG),
    approvalMode: () => mode,
    snapshot: async () => ({ mpos: { ...driver.pos }, homed: true, activeWcs: "G54", wcsOffsets: {}, toolOffsetZ: 0, state: driver.state, tool: 9999, probe: { registered: true, alive: true }, ...extra.snap?.() }),
    parseProbe: (l) => {
      const m = /^\[PRB:(-?[\d.]+),(-?[\d.]+),(-?[\d.]+)(?:,[^:]*)?:(\d)\]$/.exec(l);
      return m ? { x: Number(m[1]), y: Number(m[2]), z: Number(m[3]), success: m[4] === "1" } : undefined;
    },
    idleTimeoutMs: extra.idleTimeoutMs ?? 2000,
    ...(extra.jobStartTimeoutMs !== undefined ? { jobStartTimeoutMs: extra.jobStartTimeoutMs } : {}),
    ...(extra.linkGraceMs !== undefined ? { linkGraceMs: extra.linkGraceMs } : {}),
  });
  return { driver, store, svc };
}

async function until(fn: () => boolean, ms = 3000) {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error("timeout");
    await new Promise((r) => setTimeout(r, 5));
  }
}

const zProbe: PlanInput = {
  title: "Probe Z",
  summary: "Retract, descend near stock, probe, retract",
  steps: [
    { description: "Retract to top", gcode: ["G53 G0 Z-1"] },
    { description: "Move down 20 mm", gcode: ["G53 G0 Z-21"] },
    { description: "Probe down", gcode: ["G38.2 Z-80 F100"], capture: { kind: "probe", name: "stockTop", axis: "z" } },
    { description: "Retract", gcode: ["G53 G0 Z-1"] },
  ],
};

describe("PlanService", () => {
  it("a line that keeps moving longer than the idle timeout (a levelling grid) isn't a failure; one that hangs is", async () => {
    const { svc, driver } = setup("plan_with_checkpoints", { idleTimeoutMs: 150 });
    let mover: NodeJS.Timeout | undefined;
    driver.onLine = (l) => {
      if (!l.startsWith("M495")) return;
      driver.state = "Run";
      mover = setInterval(() => (driver.pos = { ...driver.pos, x: driver.pos.x - 0.5 }), 20);
      setTimeout(() => {
        clearInterval(mover);
        driver.state = "Idle";
      }, 500);
    };
    const p = await svc.submit({ title: "Level", summary: "", steps: [{ description: "Probe the grid", gcode: ["M495 X0 Y0 A60 B80 I6 J5 H5"] }] }, "ui", { preApproved: true });
    await until(() => p.status !== "running" && p.status !== "proposed");
    expect(p.status, p.message).toBe("done");
    driver.onLine = (l) => {
      if (l.startsWith("M495")) driver.state = "Run";
    };
    const q = await svc.submit({ title: "Level", summary: "", steps: [{ description: "Probe the grid", gcode: ["M495 X0 Y0 A60 B80 I6 J5 H5"] }] }, "ui", { preApproved: true });
    await until(() => q.status === "failed");
    expect(q.message).toMatch(/nothing moved for/);
  });

  it("rejects plans with blocked steps before approval, with reasons", async () => {
    const { svc } = setup();
    const p = await svc.submit({ title: "bad", summary: "", steps: [{ description: "x", gcode: ["BLOCK me"] }] }, "copilot");
    expect(p.status).toBe("rejected");
    expect(p.message).toMatch(/denylisted/);
    await expect(svc.approve(p.id)).rejects.toThrow(/rejected/);
  });

  it("plan_with_checkpoints: auto steps run, pauses at confirm steps, captures probe result", async () => {
    const { svc, driver } = setup();
    const p = await svc.submit(zProbe, "copilot");
    expect(p.status).toBe("proposed");
    expect(p.steps.map((s) => s.verdict.verdict)).toEqual(["auto", "confirm", "confirm", "auto"]);
    await svc.approve(p.id);
    await until(() => p.status === "paused");
    expect(p.pause).toMatchObject({ kind: "confirm", step: 1 });
    expect(driver.sent).toContain("G53 G0 Z-1");
    expect(driver.sent).not.toContain("G53 G0 Z-21");
    svc.continue(p.id);
    await until(() => p.status === "paused" && p.pause?.step === 2);
    svc.continue(p.id);
    await until(() => p.status === "done");
    expect(p.results["stockTop"]?.value).toBe(-50);
    expect(driver.pos.z).toBe(-1);
    expect(p.steps.every((s) => s.status === "done")).toBe(true);
  });

  it("the proposer's question never replaces the checker's words: both show, checker first", async () => {
    const { svc } = setup();
    const p = await svc.submit(
      {
        title: "down",
        summary: "",
        steps: [
          { description: "Up to the top", gcode: ["G53 G0 Z-1"] },
          { description: "Lower 20", gcode: ["G53 G0 Z-21"], confirmPrompt: "Probe down up to 10 mm onto the bar top?" },
        ],
      },
      "copilot",
    );
    await svc.approve(p.id);
    await until(() => p.status === "paused");
    expect(p.pause).toMatchObject({ kind: "confirm", step: 1, prompt: "Confirm: Lower 20?\n\nThe plan asks: “Probe down up to 10 mm onto the bar top?”" });
    await svc.cancel(p.id);
  });

  it("Run on the card answers step 1's question (its prompt is pinned at submit); later questions still pause", async () => {
    const { svc, driver } = setup();
    const p = await svc.submit({ title: "down", summary: "", steps: [{ description: "Lower 20", gcode: ["G53 G0 Z-21"] }, { description: "Lower 25", gcode: ["G53 G0 Z-26"] }] }, "copilot");
    expect(p.steps[0]?.checkerPrompt).toBe("Confirm: Lower 20?");
    await svc.approve(p.id, "ui", { confirmFirst: true });
    await until(() => p.status === "paused");
    expect(p.pause).toMatchObject({ kind: "confirm", step: 1 });
    expect(driver.sent).toContain("G53 G0 Z-21");
    svc.continue(p.id);
    await until(() => p.status === "done");
  });

  it("a step that plays a file waits for the whole file: Idle flickers and the idle timeout don't end it", async () => {
    const { svc, driver } = setup();
    driver.onLine = (l) => {
      if (l.startsWith("play ")) driver.progress = { lines: 10, percent: 5, elapsedSec: 1, extra: [] }; // status says Idle between moves
    };
    const p = await svc.submit({ title: "play", summary: "", steps: [{ description: "Run the probe file", gcode: ["play /sd/gcodes/probe.nc"] }] }, "copilot");
    await svc.approve(p.id);
    await new Promise((r) => setTimeout(r, 2600)); // longer than the idle timeout (2 s)
    expect(p.status).toBe("running");
    driver.progress = undefined; // the file ended
    await until(() => p.status === "done");
  });

  it("spindle on: the Z1 says Run while the spindle turns, and the step still finishes; Run with feed is still busy", async () => {
    const { svc, driver } = setup();
    driver.onLine = (l) => {
      if (/^M3/.test(l)) {
        driver.state = "Run"; // firmware: Run for as long as the spindle turns
        driver.rpm = 6000;
      }
      if (/^M5/.test(l)) {
        driver.state = "Idle";
        driver.rpm = 0;
      }
    };
    const p = await svc.submit({ title: "spin", summary: "", steps: [{ description: "Spindle on", gcode: ["M3 S6000"] }, { description: "Spindle off", gcode: ["M5"] }] }, "copilot");
    await svc.approve(p.id);
    await until(() => p.status === "done", 1500); // well inside the 2 s idle timeout
    expect(driver.sent).toContain("M5");

    const b = setup();
    b.driver.onLine = (l) => {
      if (/^M3/.test(l)) {
        b.driver.state = "Run";
        b.driver.rpm = 6000;
        b.driver.feedNow = 400; // still cutting
      }
    };
    const q = await b.svc.submit({ title: "cut", summary: "", steps: [{ description: "Spindle on and cut", gcode: ["M3 S6000"] }] }, "copilot");
    await b.svc.approve(q.id);
    await new Promise((r) => setTimeout(r, 500));
    expect(q.status).toBe("running");
    b.driver.feedNow = 0;
    await until(() => q.status === "done");
  });

  it("a step that plays a file waits for it to start: Idle before the file begins doesn't end the step", async () => {
    const { svc, driver } = setup();
    driver.onLine = (l) => {
      if (l.startsWith("play ")) setTimeout(() => (driver.progress = { lines: 10, percent: 0, elapsedSec: 0, extra: [] }), 900); // the file takes a moment to begin
    };
    const p = await svc.submit({ title: "rough", summary: "", steps: [{ description: "Rough", gcode: ["play /sd/gcodes/rough.nc"] }, { description: "after", gcode: ["G0 X1"] }] }, "copilot");
    await svc.approve(p.id);
    await until(() => driver.progress !== undefined);
    expect(p.steps[0]!.status).toBe("running");
    await new Promise((r) => setTimeout(r, 300));
    expect(p.steps[0]!.status).toBe("running");
    expect(driver.sent).not.toContain("G0 X1");
    driver.progress = undefined; // the file ended
    await until(() => p.status === "done");
  });

  it("waitFor: pauses for Will in every mode, approval doesn't answer it, and a step with no G-code is just the pause", async () => {
    const { svc, driver } = setup("plan_and_chain");
    const p = await svc.submit(
      {
        title: "two-part check",
        summary: "",
        steps: [
          { description: "Push the probe tip", gcode: [], waitFor: "Push the probe tip and hold it, then press Continue" },
          { description: "Read", gcode: ["G0 X1"], waitFor: "Let go of the tip, then press Continue" },
        ],
      },
      "copilot",
    );
    expect(p.status, p.message).toBe("proposed");
    await svc.approve(p.id, "ui", { confirmFirst: true });
    await until(() => p.status === "paused");
    expect(p.pause).toMatchObject({ kind: "confirm", step: 0, prompt: "Push the probe tip and hold it, then press Continue" });
    svc.continue(p.id);
    await until(() => p.status === "paused" && p.pause?.step === 1);
    expect(p.steps[0]!.status).toBe("done");
    expect(driver.sent).not.toContain("G0 X1");
    expect(p.pause).toMatchObject({ prompt: "Let go of the tip, then press Continue" });
    svc.continue(p.id);
    await until(() => p.status === "done");
    expect(driver.sent).toContain("G0 X1");
  });

  it("a file that never starts fails the step instead of passing it", async () => {
    const { svc } = setup(undefined, { jobStartTimeoutMs: 600 });
    const p = await svc.submit({ title: "rough", summary: "", steps: [{ description: "Rough", gcode: ["play /sd/gcodes/rough.nc"] }] }, "copilot");
    await svc.approve(p.id);
    await until(() => p.status === "failed");
    expect(p.message).toMatch(/the file didn't start within 1 s/);
  });

  it("Continue after a feed hold: Hold reports while the resume lands don't pause the plan again", async () => {
    const { svc, driver, store } = setup();
    driver.onLine = (l) => {
      if (l.startsWith("play ")) {
        driver.progress = { lines: 10, percent: 5, elapsedSec: 1, extra: [] };
        driver.state = "Run";
      }
    };
    const p = await svc.submit({ title: "rough", summary: "", steps: [{ description: "Rough", gcode: ["play /sd/gcodes/rough.nc"] }] }, "copilot");
    await svc.approve(p.id);
    await until(() => driver.state === "Run");
    driver.realtime("hold");
    await until(() => p.status === "paused" && p.pause?.kind === "hold");
    driver.resumeDelayMs = 700; // status still says Hold for a few reports
    driver.resumeTo = "Run";
    svc.continue(p.id);
    await new Promise((r) => setTimeout(r, 1200));
    expect(p.status).toBe("running");
    expect(store.recent().filter((e) => e.type === "plan.paused")).toHaveLength(1);
    driver.progress = undefined;
    driver.state = "Idle";
    await until(() => p.status === "done");
  });

  it("paused by a feed hold, resumed from elsewhere (job strip, Studio, the machine's button): the plan carries on", async () => {
    const { svc, driver, store } = setup();
    driver.onLine = (l) => {
      if (l.startsWith("play ")) {
        driver.progress = { lines: 10, percent: 5, elapsedSec: 1, extra: [] };
        driver.state = "Run";
      }
    };
    const p = await svc.submit({ title: "rough", summary: "", steps: [{ description: "Rough", gcode: ["play /sd/gcodes/rough.nc"] }] }, "copilot");
    await svc.approve(p.id);
    await until(() => driver.state === "Run");
    driver.realtime("hold");
    await until(() => p.status === "paused" && p.pause?.kind === "hold");
    driver.state = "Run"; // resumed without the plan's Continue
    await until(() => p.status === "running");
    expect(store.recent().find((e) => e.type === "plan.continued")?.source).toBe("server");
    driver.progress = undefined;
    driver.state = "Idle";
    await until(() => p.status === "done");
  });

  it("per_step mode pauses before every step", async () => {
    const { svc } = setup("per_step");
    const p = await svc.submit({ title: "t", summary: "", steps: [{ description: "up", gcode: ["G53 G0 Z-1"] }] }, "ui");
    await svc.approve(p.id);
    await until(() => p.status === "paused");
    expect(p.pause).toMatchObject({ kind: "confirm", step: 0 });
    svc.continue(p.id);
    await until(() => p.status === "done");
  });

  it("probe failure (alarm) pauses with probe_failed; continuing fails rather than repeating", async () => {
    const { svc, driver } = setup();
    driver.probeZ = undefined;
    const p = await svc.submit({ title: "t", summary: "", steps: [{ description: "probe", gcode: ["G38.2 Z-80 F100"] }] }, "ui");
    await svc.approve(p.id);
    await until(() => p.status === "paused");
    svc.continue(p.id);
    await until(() => p.status === "paused" && p.pause?.kind === "probe_failed");
    svc.continue(p.id);
    await until(() => p.status === "failed");
    expect(p.message).toMatch(/interrupted/);
  });

  it("a plan's toasts share its topic: running again takes the pause down, and a new plan moves past a failure", async () => {
    const { svc, driver } = setup();
    const notes: [string, string | undefined][] = [];
    const resolved: string[] = [];
    svc.on("notify", (_l, title, _b, topic) => notes.push([title, topic]));
    svc.on("resolved", (t) => resolved.push(t));
    driver.probeZ = undefined;
    const p = await svc.submit({ title: "t", summary: "", steps: [{ description: "probe", gcode: ["G38.2 Z-80 F100"] }] }, "ui");
    await svc.approve(p.id);
    await until(() => p.status === "paused");
    svc.continue(p.id);
    await until(() => p.status === "paused" && p.pause?.kind === "probe_failed");
    expect(notes).toEqual([["Plan paused: t", `plan:${p.id}`]]);
    svc.continue(p.id);
    await until(() => p.status === "failed");
    expect(resolved).toEqual([`plan:${p.id}`]);
    expect(notes.at(-1)).toEqual(["Plan failed: t", `plan:${p.id}`]);
    await svc.submit({ title: "again", summary: "", steps: [{ description: "read", gcode: ["?"] }] }, "ui");
    expect(resolved).toEqual([`plan:${p.id}`, `plan:${p.id}`]);
  });

  it("position deviation pauses the plan", async () => {
    const { svc, driver } = setup();
    driver.skew = 0.5;
    const p = await svc.submit({ title: "t", summary: "", steps: [{ description: "up", gcode: ["G53 G0 Z-1"] }, { description: "up again", gcode: ["G53 G0 Z-1"] }] }, "ui");
    await svc.approve(p.id);
    await until(() => p.status === "paused");
    expect(p.pause?.kind).toBe("deviation");
  });

  it("a link drop while a file plays keeps watching the job; a long one pauses, and Continue re-attaches", async () => {
    const { svc, driver } = setup("plan_with_checkpoints", { linkGraceMs: 600 });
    driver.onLine = (l) => {
      if (l.startsWith("play ")) driver.progress = { lines: 10, percent: 5, elapsedSec: 1, extra: [] };
    };
    const p = await svc.submit({ title: "dish", summary: "", steps: [{ description: "Cut", gcode: ["play /sd/gcodes/dish.nc"] }, { description: "after", gcode: ["G0 Z-1"] }] }, "copilot");
    await svc.approve(p.id);
    await until(() => driver.progress !== undefined && p.steps[0]!.status === "running");
    // a short drop: the plan never pauses
    driver.connection = "disconnected";
    await new Promise((r) => setTimeout(r, 300));
    driver.connection = "connected";
    await new Promise((r) => setTimeout(r, 200));
    expect(p.status).toBe("running");
    // a long one: paused, saying the machine keeps playing
    driver.connection = "disconnected";
    await until(() => p.status === "paused");
    expect(p.pause).toMatchObject({ kind: "link_lost", message: expect.stringMatching(/keeps playing it/) });
    driver.connection = "connected";
    driver.progress = undefined; // the job ended while we couldn't see it
    svc.continue(p.id);
    await until(() => p.status === "done");
    expect(p.steps.map((s) => s.status)).toEqual(["done", "done"]);
  });

  it("link loss before a step pauses; continuing after reconnect runs it", async () => {
    const { svc, driver } = setup();
    driver.connection = "disconnected";
    const p = await svc.submit({ title: "t", summary: "", steps: [{ description: "up", gcode: ["G53 G0 Z-1"] }] }, "ui");
    await svc.approve(p.id);
    await until(() => p.status === "paused");
    expect(p.pause?.kind).toBe("link_lost");
    driver.connection = "connected";
    svc.continue(p.id);
    await until(() => p.status === "done");
  });

  it("stale link: motion steps pause with link_lost 'stale: last status Ns ago'; reads still run", async () => {
    const { svc, driver } = setup();
    driver.connection = "stale";
    driver.statusAt = Date.now() - 4200;
    const p = await svc.submit(
      { title: "t", summary: "", steps: [{ description: "read", gcode: ["$#"] }, { description: "up", gcode: ["G53 G0 Z-1"] }] },
      "ui",
    );
    await svc.approve(p.id);
    await until(() => p.status === "paused");
    expect(p.steps[0]!.status).toBe("done"); // read-only step ran while stale
    expect(p.pause).toMatchObject({ kind: "link_lost", step: 1 });
    expect(p.pause?.kind === "link_lost" && p.pause.message).toMatch(/^The machine stopped reporting \(last status 4\.\d+s ago\)/);
    expect(driver.sent).not.toContain("G53 G0 Z-1");
    svc.continue(p.id); // still stale: pauses again, nothing sent
    await until(() => p.status === "paused");
    expect(driver.sent).not.toContain("G53 G0 Z-1");
    driver.connection = "connected";
    svc.continue(p.id);
    await until(() => p.status === "done");
    expect(driver.sent).toContain("G53 G0 Z-1");
  });

  it("stop sends hold + reset and aborts the plan", async () => {
    const { svc, driver } = setup();
    const p = await svc.submit(zProbe, "copilot");
    await svc.approve(p.id);
    await until(() => p.status === "paused");
    await svc.stop();
    expect(p.status).toBe("aborted");
    expect(driver.realtimes).toEqual(["hold", "reset"]);
    expect(svc.active).toBeUndefined();
    expect(p.steps.slice(2).every((s) => s.status === "skipped")).toBe(true);
  });

  it("one active plan at a time; preApproved chains start immediately", async () => {
    const { svc } = setup();
    const a = await svc.submit(zProbe, "copilot");
    await svc.approve(a.id);
    const b = await svc.submit(zProbe, "copilot");
    await expect(svc.approve(b.id)).rejects.toThrow(/Another plan/);
    await svc.stop();
    const c = await svc.submit({ title: "c", summary: "", steps: [{ description: "up", gcode: ["G53 G0 Z-1"] }] }, "copilot", { preApproved: true });
    await until(() => c.status === "done");
  });

  it("re-classifies with live position: a step that became risky asks first", async () => {
    const { svc, driver } = setup();
    const p = await svc.submit({ title: "t", summary: "", steps: [{ description: "go", gcode: ["G53 G0 Z-1"] }] }, "ui");
    // Plan-time verdict auto; mutate the step so the live classification is confirm.
    p.steps[0]!.gcode = ["G53 G0 Z-5"];
    await svc.approve(p.id);
    await until(() => p.status === "paused");
    expect(p.pause?.kind).toBe("confirm");
    void driver;
  });

  const restart = (svc: PlanService, driver: ScriptedDriver, store: Store) => new PlanService({ ...(svc as unknown as { deps: ConstructorParameters<typeof PlanService>[0] }).deps, driver, store });

  it("a plan paused at a question comes back paused there after a restart; Continue carries on", async () => {
    const { svc, store, driver } = setup();
    const p = await svc.submit(zProbe, "mcp");
    await svc.approve(p.id);
    await until(() => p.status === "paused");
    expect(p.pause).toMatchObject({ kind: "confirm", step: 1 });
    const svc2 = restart(svc, driver, store);
    const back = svc2.get(p.id)!;
    expect(back.status).toBe("paused");
    expect(back.pause).toMatchObject({ kind: "confirm", step: 1 });
    expect(svc2.active?.id).toBe(p.id);
    expect(svc2.list(5).length).toBe(1);
    driver.probeZ = -50;
    svc2.continue(p.id);
    await until(() => back.pause?.kind === "confirm" && back.pause.step === 2);
    svc2.continue(p.id);
    await until(() => back.status === "done");
    expect(back.results["stockTop"]?.value).toBe(-50);
  });

  it("a step cut short by a restart waits for Will: skip it, or run it again from its start", async () => {
    const { svc, store, driver } = setup();
    const p = await svc.submit(zProbe, "mcp");
    await svc.approve(p.id);
    await until(() => p.status === "paused");
    // As if the server died while step 2 was moving.
    const mid = JSON.parse(JSON.stringify(p)) as Plan;
    mid.status = "running";
    mid.pause = undefined;
    mid.current = 1;
    mid.steps[1]!.status = "running";
    mid.steps[1]!.startedAt = Date.now();
    const save = (pl: Plan) => store.db.prepare("UPDATE plans SET status = ?, json = ? WHERE id = ?").run(pl.status, JSON.stringify(pl), pl.id);
    save(mid);
    const sent = driver.sent.length;
    const svc2 = restart(svc, driver, store);
    const back = svc2.get(p.id)!;
    expect(back.pause).toMatchObject({ kind: "restarted", step: 1, partial: true });
    expect(back.pause?.kind === "restarted" && back.pause.message).toMatch(/during step 2 \(Move down 20 mm\)/);
    expect(back.steps[1]!.status).toBe("pending");
    await new Promise((r) => setTimeout(r, 50));
    expect(driver.sent.length).toBe(sent); // nothing moves on its own
    expect(() => svc2.continue(p.id, "ui", { skip: true })).not.toThrow();
    await until(() => back.pause?.kind === "confirm");
    expect(back.pause).toMatchObject({ kind: "confirm", step: 2 });
    expect(back.steps[1]!.status).toBe("skipped");
    expect(driver.sent.slice(sent)).toEqual([]);

    // Again, this time running the step again: no second question for it.
    save(mid);
    const svc3 = restart(svc, driver, store);
    const again = svc3.get(p.id)!;
    expect(() => svc3.continue(p.id, "ui", { skip: false })).not.toThrow();
    await until(() => again.pause?.kind === "confirm" && again.pause.step === 2);
    expect(again.steps[1]!.status).toBe("done");
    expect(driver.sent.slice(sent)).toContain("G53 G0 Z-21");
  });

  describe("a step playing a file when the server stopped", () => {
    const rough = { title: "rough", summary: "", steps: [{ description: "Rough", gcode: ["G54", "play /sd/gcodes/rough.nc"] }, { description: "after", gcode: ["G0 X1"] }] };
    /** The plan as saved by a server that died while step 1's file played. */
    const diedMidFile = async (svc: PlanService, store: Store) => {
      const p = await svc.submit(rough, "copilot");
      const mid = JSON.parse(JSON.stringify(p)) as Plan;
      mid.status = "running";
      mid.current = 0;
      mid.steps[0]!.status = "running";
      mid.steps[0]!.startedAt = Date.now();
      store.db.prepare("UPDATE plans SET status = ?, json = ? WHERE id = ?").run(mid.status, JSON.stringify(mid), mid.id);
      return p.id;
    };

    it("doesn't hold up a stop once the file plays", async () => {
      const { svc, driver } = setup();
      driver.onLine = (l) => {
        if (l.startsWith("play ")) driver.progress = { lines: 10, percent: 5, elapsedSec: 1, extra: [] };
      };
      const p = await svc.submit(rough, "copilot");
      await svc.approve(p.id);
      await until(() => p.steps[0]!.status === "running" && driver.progress !== undefined);
      await until(() => svc.watchingFile);
      driver.progress = undefined;
      await until(() => p.status === "done");
      expect(svc.watchingFile).toBe(false);
    });

    it("re-attaches and watches it end, sends nothing again, then waits before the next step", async () => {
      const { svc, store, driver } = setup();
      const id = await diedMidFile(svc, store);
      driver.progress = { lines: 500, percent: 40, elapsedSec: 600, extra: [] };
      const sent = driver.sent.length;
      const svc2 = restart(svc, driver, store);
      const back = svc2.get(id)!;
      expect(back.status).toBe("running");
      expect(back.steps[0]!.status).toBe("running");
      await until(() => svc2.watchingFile);
      await new Promise((r) => setTimeout(r, 100));
      expect(back.status).toBe("running");
      driver.progress = undefined; // the file ended
      await until(() => back.status === "paused");
      expect(back.steps[0]!.status).toBe("done");
      expect(back.pause).toMatchObject({ kind: "restarted", step: 1, partial: false });
      expect(back.pause?.kind === "restarted" && back.pause.message).toMatch(/played its file to the end after the server restarted\. Continue to run step 2 \(after\)/);
      expect(driver.sent.slice(sent)).toEqual([]);
      svc2.continue(id);
      await until(() => back.status === "done");
      expect(driver.sent.slice(sent)).toContain("G0 X1");
      expect(driver.sent.slice(sent).some((l) => l.startsWith("play"))).toBe(false);
    });

    it("a file that ended unseen says so; one stopped by an alarm fails the plan", async () => {
      const { svc, store, driver } = setup();
      const id = await diedMidFile(svc, store);
      const sent = driver.sent.length;
      const back = restart(svc, driver, store).get(id)!;
      await until(() => back.status === "paused");
      expect(back.pause?.kind === "restarted" && back.pause.message).toMatch(/ended while the server was restarting, so the server didn't see how\. Check the part\. Then Continue to run step 2/);
      expect(driver.sent.slice(sent)).toEqual([]);

      const id2 = await diedMidFile(svc, store);
      store.db.prepare("UPDATE plans SET status = 'aborted' WHERE id = ?").run(id);
      driver.state = "Alarm";
      driver.haltReason = 10;
      const failed = restart(svc, driver, store).get(id2)!;
      await until(() => failed.status === "failed");
      expect(failed.message).toMatch(/Step 1: the machine is in alarm 10; its file stopped while the server was restarting/);
      expect(driver.sent.slice(sent)).toEqual([]);
    });
  });

  it("after a restart, proposed plans still wait for approval, and Cancel ends a restarted plan without touching the machine", async () => {
    const { svc, store, driver } = setup();
    const proposed = await svc.submit(zProbe, "copilot");
    expect(proposed.status).toBe("proposed");
    const svc2 = restart(svc, driver, store);
    expect(svc2.pending().map((x) => [x.id, x.status])).toEqual([[proposed.id, "proposed"]]);
    driver.probeZ = -50;
    await svc2.approve(proposed.id);
    await until(() => svc2.get(proposed.id)!.status === "paused");
    // between steps 1 and 2 when the server stopped
    const mid = JSON.parse(JSON.stringify(svc2.get(proposed.id))) as Plan;
    mid.status = "running";
    mid.pause = undefined;
    mid.steps[1]!.status = "pending";
    store.db.prepare("UPDATE plans SET status = 'running', json = ? WHERE id = ?").run(JSON.stringify(mid), mid.id);
    const svc3 = restart(svc, driver, store);
    const back = svc3.get(proposed.id)!;
    expect(back.pause).toMatchObject({ kind: "restarted", step: 1, partial: false });
    expect(() => svc3.continue(back.id, "ui", { skip: true })).toThrow(/Only a step the server restart interrupted/);
    const rt = driver.realtimes.length;
    await svc3.cancel(back.id);
    expect(back.status).toBe("aborted");
    expect(driver.realtimes.length).toBe(rt);
    expect(svc3.active).toBeUndefined();
  });
});

describe("PlanService.cancel", () => {
  it("cancelling at a confirm prompt ends the plan without hold/reset", async () => {
    const { svc, driver } = setup();
    const p = await svc.submit(zProbe, "copilot");
    await svc.approve(p.id);
    await until(() => p.status === "paused");
    await svc.cancel(p.id);
    expect(p.status).toBe("aborted");
    expect(driver.realtimes).toEqual([]);
    expect(svc.active).toBeUndefined();
  });

describe("stale proposals", () => {
  it("a proposal nobody approved within 2 h is withdrawn, saying why", async () => {
    const { svc: plans } = setup();
    const p = await plans.submit({ title: "Old", summary: "s", steps: [{ description: "Absolute", gcode: ["G90"] }] }, "copilot");
    expect(p.status).toBe("proposed");
    plans.expireProposals(p.createdAt + PROPOSAL_TTL_MS - 1);
    expect(plans.get(p.id)!.status).toBe("proposed");
    plans.expireProposals(p.createdAt + PROPOSAL_TTL_MS + 1);
    expect(plans.get(p.id)).toMatchObject({ status: "declined", message: expect.stringMatching(/^Withdrawn: not approved within 2 h/) });
  });
});


describe("earned trust: clean repeats", () => {
  const reprobe = (x: number, extra: Partial<PlanInput> = {}): PlanInput => ({
    title: "Re-probe the top",
    summary: "s",
    steps: [
      { description: "Over the bar", gcode: [`G0 X${x} Y-96`] },
      { description: "Probe down", gcode: ["G38.2 Z-10 F60"] },
      { description: "Up", gcode: ["G0 Z-1"] },
    ],
    ...extra,
  });
  const at = { activeWcs: "G55", wcsOffsets: { G55: { x: -151, y: -96, z: -22 } } };

  async function runClean(svc: PlanService, input: PlanInput): Promise<Plan> {
    const p = await svc.submit(input, "copilot");
    await svc.approve(p.id, "ui", { confirmFirst: true });
    for (let i = 0; i < 10 && svc.get(p.id)!.status !== "done"; i++) {
      await until(() => svc.get(p.id)!.status !== "running");
      if (svc.get(p.id)!.status === "paused") svc.continue(p.id);
    }
    expect(svc.get(p.id)!.status).toBe("done");
    return svc.get(p.id)!;
  }

  it("a verified repeat skips the confirms its original had; after two clean runs, 'just do it' starts it", async () => {
    let repeats: SafetyConfig["repeats"] = "fewer_stops";
    const { svc } = setup("plan_with_checkpoints", { safety: () => ({ ...DEFAULT_SAFETY_CONFIG, repeats }), snap: () => at });
    const first = await runClean(svc, reprobe(-150));
    expect(first.ranWith).toMatchObject({ tool: 9999, activeWcs: "G55", wcsOffset: { x: -151 } });

    const second = await svc.submit(reprobe(-149.5, { repeatOf: first.id }), "copilot");
    expect(second.repeat).toEqual({ verified: true, of: first.id, cleanRuns: 1, changes: ["X +0.50"], trusted: [1], autoStarted: false });
    expect(second.status).toBe("proposed");
    await svc.approve(second.id, "ui");
    await until(() => svc.get(second.id)!.status === "done");
    expect(svc.get(second.id)!.steps.every((s) => s.status === "done")).toBe(true);

    // asked to just do it, but Settings don't allow it: waits for approval
    const third = await svc.submit(reprobe(-149.5, { repeatOf: second.id, autoStart: true }), "copilot");
    expect(third.repeat).toMatchObject({ verified: true, cleanRuns: 2, autoStarted: false });
    expect(third.status).toBe("proposed");
    svc.decline(third.id);
    repeats = "run_when_asked";
    const fourth = await svc.submit(reprobe(-149.5, { repeatOf: second.id, autoStart: true }), "copilot");
    expect(fourth.repeat).toMatchObject({ verified: true, cleanRuns: 2, autoStarted: true });
    await until(() => svc.get(fourth.id)!.status === "done");
  });

  it("refuses a repeat that isn't one, saying why; every confirm then applies", async () => {
    let tool = 9999;
    const { svc, driver } = setup("plan_with_checkpoints", { snap: () => ({ ...at, tool }) });
    const first = await runClean(svc, reprobe(-150));
    expect((await svc.submit(reprobe(-140, { repeatOf: first.id }), "copilot")).repeat).toEqual({ verified: false, of: first.id, reason: "step 1 moves X 10.00 mm further than before (more than 2)" });
    expect((await svc.submit({ ...reprobe(-150), steps: [...reprobe(-150).steps, { description: "x", gcode: ["G0 Z-1"] }], repeatOf: first.id }, "copilot")).repeat).toMatchObject({ verified: false, reason: "it has 4 steps; the earlier plan had 3" });
    tool = 1;
    expect((await svc.submit(reprobe(-150, { repeatOf: first.id }), "copilot")).repeat).toMatchObject({ verified: false, reason: "the tool changed (T9999 then, T1 now)" });
    tool = 9999;
    driver.state = "Alarm";
    driver.publish();
    driver.state = "Idle";
    driver.publish();
    const p = await svc.submit(reprobe(-150, { repeatOf: first.id }), "copilot");
    expect(p.repeat).toMatchObject({ verified: false, reason: "the machine alarmed since the earlier plan" });
    expect(p.steps.some((s) => s.trusted)).toBe(false);
  });
});

});
