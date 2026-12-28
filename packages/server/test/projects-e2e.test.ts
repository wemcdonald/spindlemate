import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeZ1 } from "makera-z1/sim";
import { DEFAULT_SAFETY_CONFIG, parseProbeLine } from "@spindlemate/protocol";
import { DEFAULT_DRIVER_OPTIONS, MachineDriver } from "../src/driver.js";
import { PlanService } from "../src/plans.js";
import { Store } from "../src/store.js";
import { Library } from "../src/library.js";
import { JobService } from "../src/jobs.js";
import { tcpTransport } from "makera-z1/node";
import { safetyClassifier } from "../src/classifier.js";
import { liveSnapshot } from "../src/snapshot.js";
import { createDemoPart } from "../src/projects/demo.js";
import { actAsHuman, projectsRig, registerProbe } from "./support/projects.js";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function until(fn: () => boolean, ms = 15000): Promise<void> {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error("timeout");
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe("menorah demo: 2-piece run against fake-z1 (real driver, classifier, plan executor, jobs)", () => {
  it(
    "cuts, aligns, probes, measures, adjusts and finishes two pieces",
    async () => {
      // Bar top at machine Z -40; free face at machine X -60.
      const fake = new FakeZ1({ tcpPort: 0, speedMmPerSec: 1500, playDurationMs: 250, probeSurfaces: { z: -40, xMax: -60 } });
      const { tcpPort } = await fake.start();
      cleanups.push(() => fake.stop());
      const driver = new MachineDriver({ ...DEFAULT_DRIVER_OPTIONS, host: "127.0.0.1", port: tcpPort, transport: tcpTransport, readOnly: false, discoveryPort: undefined, pollMs: 50, replyQuietMs: 60 });
      cleanups.push(() => driver.stop());
      driver.start();
      await until(() => driver.connection === "connected" && driver.lastStatus !== undefined);
      const store = new Store(":memory:");
      cleanups.push(() => store.close());
      const library = new Library(store.db, mkdtempSync(join(tmpdir(), "mc-lib-")), () => undefined);
      const jobs = new JobService(driver, library, 4000);
      const plans = new PlanService({
        driver,
        store,
        classifier: safetyClassifier,
        safety: () => DEFAULT_SAFETY_CONFIG,
        approvalMode: () => "plan_with_checkpoints",
        // The classifier sees the same (scripted) probe registration the run engine does.
        snapshot: () => liveSnapshot(driver, { probeSnapshot: () => (pr ? { registered: pr.ms.probe.registered, alive: pr.ms.probe.alive } : undefined) }),
        parseProbe: parseProbeLine,
        idleTimeoutMs: 10000,
      });
      const readWcs = async (w: "G54" | "G55" | "G56" | "G57" | "G58" | "G59") => {
        const o = await driver.readOffsets("server");
        const v = o.wcs[w];
        return v ? { x: v.x, y: v.y, z: v.z } : undefined;
      };
      const pr = projectsRig({ store, plans, jobs, library, machine: driver, readWcs });
      cleanups.push(pr.cleanup);
      const p = pr.projects;
      const demo = await createDemoPart(p.parts);
      await driver.home("ui");
      await until(() => driver.homed === true && driver.lastStatus?.state === "Idle");

      const run = p.runs.createRun({ processId: `${demo.id}:main`, quantity: 2, order: "piece_major", name: "Menorah ×2" });
      await p.runs.startRun(run.id);
      const log: string[] = [];
      const stems = [20.62, 20.63];
      const done = await actAsHuman(
        p,
        plans,
        run.id,
        {
          log,
          beforeStart: (r) => {
            // The human swaps tools as the ops need them (registering the probe passes its check).
            if (r.opId === "op10" || r.opId === "op50") {
              pr.ms.tool.tool = 1;
              fake.tool = 1;
              pr.ms.probe = { registered: false, which: undefined, alive: undefined, checkedAt: undefined, message: undefined };
            }
            if (r.opId === "op30" || r.opId === "op40") {
              registerProbe(pr.ms);
              fake.tool = 9999;
            }
            if (r.opId === "op80") {
              pr.ms.tool.tool = 2;
              fake.tool = 2;
            }
            p.runs.refresh();
          },
          measure: (r) => ({ stem_d: stems[r.piece - 1]! }),
        },
        170_000,
      );
      expect(done.status, log.slice(-20).join("\n")).toBe("done");
      expect(done.pieces.map((t) => t.status)).toEqual(["done", "done"]);
      for (const t of done.pieces) {
        const rec = (id: string) => t.ops.find((o) => o.opId === id)!;
        expect(t.ops.every((o) => o.status === "passed"), JSON.stringify(t.ops.map((o) => [o.opId, o.status, o.note]))).toBe(true);
        // align: one round, the bar is true on the fake (all four touches at -40)
        expect(rec("op30").rounds).toHaveLength(1);
        expect(rec("op30").values["magnitude"]).toBeCloseTo(0, 3);
        // probe: axis height and X0 from the bar top and the free face
        expect(rec("op40").values["top_z"]).toBeCloseTo(-40, 1);
        expect(rec("op40").values["axis_z"]).toBeCloseTo(-56.265, 1);
        expect(rec("op40").values["face_x"]).toBeCloseTo(-60, 1);
        // cuts ran the part's files at the version's commit
        for (const op of ["op10", "op50", "op80"]) expect(rec(op).ran).toMatchObject({ md5: expect.stringMatching(/^[0-9a-f]{32}$/), commit: expect.stringMatching(/^[0-9a-f]{40}$/) });
        expect(rec("op70").offsetChanges).toHaveLength(1);
      }
      // the finish allowance landed in G55 (piece 2: -(20.63-20.60)/2 = -0.015 after its own re-probe)
      const o = await driver.readOffsets("ui");
      expect(o.wcs.G55?.z).toBeCloseTo(-56.265 - 0.015, 3);
      expect(o.wcs.G55?.x).toBeCloseTo(-61, 1);
      expect(fake.readFile("/sd/gcodes/menorah-setup2-finish.nc")).toBeDefined();
      // setup 1 never touched setup 2's zero: G54 stays as it was (0 on the fake)
      expect(o.wcs.G54?.z).toBeCloseTo(0, 3);
      expect(Object.keys(done.opDurations)).toHaveLength(8);
      const types = new Set(store.recent(2000).map((e) => e.type));
      for (const t of ["run.created", "run.op.started", "run.align.round", "run.op.measured", "offset.change", "run.done"]) expect(types.has(t), t).toBe(true);
    },
    180_000,
  );
});
