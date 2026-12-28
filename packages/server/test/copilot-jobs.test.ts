/**
 * The copilot hears when a job ends, concisely, so it can react without Will reporting it: jobs
 * started from the Run button or Studio get a "[Job ended]" turn; a job its own plan started is
 * reported by that plan's outcome instead.
 */
import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it } from "vitest";
import type { JobState } from "@spindlemate/protocol";
import { Copilot } from "../src/copilot/copilot.js";
import { rig, say, StubProvider, until, type StubMsg, type StubUser } from "./support/scripted.js";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c();
});

const IDLE: JobState = { phase: "idle", path: undefined, libraryId: undefined, upload: undefined, message: undefined, startedAt: undefined, endedAt: undefined };
const users = (h: StubMsg[]) => h.filter((m): m is StubUser => m.role === "user");

function setup() {
  const r = rig();
  cleanups.push(r.cleanup);
  const jobs = new EventEmitter<{ job: [JobState] }>();
  const provider = new StubProvider([say("Hi.")]);
  const copilot = new Copilot({ store: r.store, plans: r.plans, tools: r.toolDeps, provider: () => provider, approvalMode: r.approvalMode, systemPrompt: "SYSTEM", jobs, machineState: () => "Idle, homed" });
  const job = (j: Partial<JobState>) => jobs.emit("job", { ...IDLE, ...j });
  return { ...r, jobs, provider, copilot, job };
}

describe("copilot hears when a job ends", () => {
  it("a job it didn't start: one short [Job ended] turn in the conversation on screen", async () => {
    const s = setup();
    const id = await s.copilot.send(undefined, "I'm running the probe file from Studio.");
    await s.copilot.idle(id);
    s.provider.script.push(say("The probe file finished; reading the touches now."));
    const t0 = Date.now() - 125_000;
    s.job({ phase: "running", path: "/sd/gcodes/menorah-setup2-probe-v2.nc", startedAt: t0, message: "Job started outside this server" });
    s.job({ phase: "done", path: "/sd/gcodes/menorah-setup2-probe-v2.nc", startedAt: t0, endedAt: t0 + 125_000 });
    await until(() => s.provider.requests.length === 2);
    await s.copilot.idle(id);
    const last = users(s.provider.requests[1]!.history).at(-1)!;
    expect(last.text).toMatch(/^\[Job ended\] menorah-setup2-probe-v2\.nc finished after 2 min 5 s\. Machine: Idle, homed\./);
    expect(last.text).toMatch(/tell Will in a sentence or two/);
    // the same end again (a re-sent job message) doesn't make a second turn
    s.job({ phase: "done", path: "/sd/gcodes/menorah-setup2-probe-v2.nc", startedAt: t0, endedAt: t0 + 125_000 });
    await new Promise((r) => setTimeout(r, 100));
    expect(s.provider.requests).toHaveLength(2);
    // a failed job says why
    s.provider.script.push(say("Alarm 10: soft limit."));
    s.job({ phase: "running", path: "/sd/gcodes/a.nc", startedAt: t0 + 200_000 });
    s.job({ phase: "failed", path: "/sd/gcodes/a.nc", startedAt: t0 + 200_000, endedAt: t0 + 210_000, message: "Alarm during job (code 10)" });
    await until(() => s.provider.requests.length === 3);
    expect(users(s.provider.requests[2]!.history).at(-1)!.text).toMatch(/^\[Job ended\] a\.nc failed after 10 s \(Alarm during job \(code 10\)\)\./);
  });

  it("no conversation yet: nothing is sent", async () => {
    const s = setup();
    s.job({ phase: "running", path: "/sd/gcodes/a.nc", startedAt: 1 });
    s.job({ phase: "done", path: "/sd/gcodes/a.nc", startedAt: 1, endedAt: 2 });
    await new Promise((r) => setTimeout(r, 100));
    expect(s.provider.requests).toHaveLength(0);
  });
});
