import { afterEach, describe, expect, it } from "vitest";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { FakeZ1 } from "makera-z1/sim";
import { DEFAULT_SAFETY_CONFIG, parseProbeLine, type ClientMessage, type ProcessDraft, type ServerMessage, type Suggestion } from "@spindlemate/protocol";
import { analyzeGcode } from "../src/analyze.js";
import { buildApp } from "../src/app.js";
import { Auth } from "../src/auth.js";
import { CameraBroker, type CameraSource } from "../src/camera.js";
import { safetyClassifier } from "../src/classifier.js";
import { DEFAULT_DRIVER_OPTIONS, MachineDriver } from "../src/driver.js";
import { JobService } from "../src/jobs.js";
import { Library } from "../src/library.js";
import { PlanService } from "../src/plans.js";
import { git } from "../src/projects/git.js";
import { parseProcessYaml } from "../src/projects/process.js";
import { registerProjects } from "../src/projects/register.js";
import { Settings } from "../src/settings.js";
import { liveSnapshot } from "../src/snapshot.js";
import { Store } from "../src/store.js";
import { tcpTransport } from "makera-z1/node";
import { createOnboarding } from "../src/onboarding/plugin.js";
import { FIXTURES } from "./fixtures/m4-session.js";
import { projectsRig } from "./support/projects.js";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function until(fn: () => boolean, ms = 15000, what = "condition"): Promise<void> {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error(`timeout waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

class NullSource implements CameraSource {
  start(): void {}
  stop(): void {}
}

const tmp = (p: string) => {
  const d = mkdtempSync(join(tmpdir(), p));
  cleanups.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
};

describe("onboarding over WS against fake-z1 (real driver, jobs, parts, journal)", () => {
  it(
    "import -> suggestion -> repo draft -> save; two plays of a file -> suggestion -> session draft -> new Part",
    async () => {
      const fake = new FakeZ1({ tcpPort: 0, speedMmPerSec: 3000, playDurationMs: 250 });
      const { tcpPort } = await fake.start();
      cleanups.push(() => fake.stop());
      const driver = new MachineDriver({ ...DEFAULT_DRIVER_OPTIONS, host: "127.0.0.1", port: tcpPort, transport: tcpTransport, readOnly: false, discoveryPort: undefined, pollMs: 50, replyQuietMs: 60 });
      cleanups.push(() => driver.stop());
      driver.start();
      await until(() => driver.connection === "connected" && driver.lastStatus !== undefined, 15000, "connection");
      const store = new Store(":memory:");
      cleanups.push(() => store.close());
      const library = new Library(store.db, tmp("mc-lib-"), analyzeGcode);
      const jobs = new JobService(driver, library, 4000);
      const settings = new Settings(store.db);
      const plans = new PlanService({
        driver,
        store,
        classifier: safetyClassifier,
        safety: () => DEFAULT_SAFETY_CONFIG,
        approvalMode: () => "plan_with_checkpoints",
        snapshot: () => liveSnapshot(driver, { probeSnapshot: () => undefined }),
        parseProbe: parseProbeLine,
        idleTimeoutMs: 10000,
      });
      const pr = projectsRig({ store, plans, jobs, library, machine: driver });
      cleanups.push(pr.cleanup);
      const onboarding = createOnboarding({ store, settings, library, jobs, projects: pr.projects, pollMs: 40 });
      cleanups.push(() => onboarding.close());
      const app = await buildApp({
        driver,
        store,
        library,
        jobs,
        settings,
        auth: new Auth(store.db, settings),
        camera: new CameraBroker(new NullSource()),
        webDist: undefined,
        jogHeartbeatTimeoutMs: 600,
        logger: false,
        plugins: [async (a, { broadcast }) => registerProjects(a, pr.projects, { broadcast, log: (s, t, p) => store.log(s, t, p), library: () => library.list() }), onboarding.plugin],
      });
      await app.listen({ host: "127.0.0.1", port: 0 });
      cleanups.push(() => app.close());
      const addr = app.server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;

      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      const msgs: ServerMessage[] = [];
      ws.on("message", (d) => msgs.push(JSON.parse(String(d)) as ServerMessage));
      await new Promise((r) => ws.once("open", r));
      cleanups.push(() => ws.close());
      const send = (m: ClientMessage) => ws.send(JSON.stringify(m));
      const next = async <T extends ServerMessage["type"]>(type: T, pred: (m: Extract<ServerMessage, { type: T }>) => boolean = () => true, from = 0): Promise<Extract<ServerMessage, { type: T }>> => {
        let hit: Extract<ServerMessage, { type: T }> | undefined;
        await until(() => (hit = msgs.slice(from).find((m): m is Extract<ServerMessage, { type: T }> => m.type === type && pred(m as Extract<ServerMessage, { type: T }>))) !== undefined, 20000, type);
        return hit!;
      };
      const lastSuggestions = (): Suggestion[] => [...msgs].reverse().find((m): m is Extract<ServerMessage, { type: "suggestions" }> => m.type === "suggestions")?.suggestions ?? [];

      // Connect: the (empty) suggestions list arrives with the hello.
      await next("suggestions");
      expect(lastSuggestions()).toEqual([]);

      // --- 1. Import a repo with no process.yaml -> repo_without_process -> draft -> save ---
      const src = join(tmp("mc-src-"), "repo-bracket");
      cpSync(join(FIXTURES, "repo-bracket"), src, { recursive: true });
      await git(src, ["init", "-q", "-b", "main"]);
      await git(src, ["add", "-A"]);
      await git(src, ["commit", "-q", "-m", "CAM output"]);
      send({ type: "partImport", url: src, branch: undefined });
      const sug = await next("suggestions", (m) => m.suggestions.some((s) => s.trigger === "repo_without_process"));
      const repoSug = sug.suggestions.find((s) => s.trigger === "repo_without_process")!;
      expect(repoSug.body).toMatch(/^This repo has 4 G-code files and a README, but no steps yet\./);
      const partId = String(repoSug.context["partId"]);
      expect(partId).toBe("repo-bracket");

      let mark = msgs.length;
      send({ type: "suggestionAct", id: repoSug.id, actionId: "primary" });
      await next("suggestions", (m) => !m.suggestions.some((s) => s.id === repoSug.id), mark);
      send({ type: "draftFromPart", partId });
      const draft = (await next("draft", (m) => m.draft.origin.kind === "repo", mark)).draft;
      expect(draft.ops).toHaveLength(10);
      expect(draft.found?.readme?.heading).toBe("Making one");

      mark = msgs.length;
      send({ type: "draftAnswer", draftId: draft.id, questionId: "q-wcs-g54", optionId: "own_wcs" });
      const answered = (await next("draft", (m) => m.draft.id === draft.id, mark)).draft;
      expect(answered.setups.map((s) => s.wcs)).toEqual(["G54", "G55"]);

      mark = msgs.length;
      send({ type: "draftSave", draftId: draft.id });
      const saved = await next("draftSaved", (m) => m.draftId === draft.id, mark);
      expect(saved.partId).toBe(partId);
      await next("process", (m) => m.process.id === `${partId}:main`, mark);
      const cwd = pr.projects.parts.path(partId);
      expect((await git(cwd, ["log", "-1", "--format=%s"])).trim()).toBe("process: drafted from the repo (10 steps in 2 setups)");
      expect(parseProcessYaml(readFileSync(join(cwd, "process.yaml"), "utf8"), partId).ops).toHaveLength(10);

      // A gone draft is a plain draftError.
      mark = msgs.length;
      send({ type: "draftSave", draftId: draft.id });
      expect((await next("draftError", () => true, mark)).message).toMatch(/That draft is gone/);

      // --- 2. Plain controller use: home, run op1, op2, op1 again -> file_repeat -> session draft -> new Part ---
      const read = (f: string) => new Uint8Array(readFileSync(join(FIXTURES, "repo-bracket", f)));
      const op1 = library.add("bracket-op1-face-profile.nc", read("bracket-op1-profile.nc"));
      const op2 = library.add("bracket-op2-flip-face.nc", read("bracket-op2-face.nc"));
      send({ type: "home" });
      await until(() => driver.homed === true && driver.lastStatus?.state === "Idle", 15000, "homed");
      for (const f of [op1, op2, op1]) {
        mark = msgs.length;
        send({ type: "runLibraryFile", id: f.id });
        // the files' M6 lines stop the job in Tool (as on the Z1): press Continue at each
        const tc = setInterval(() => {
          if (driver.lastStatus?.state === "Tool") send({ type: "toolContinue" });
        }, 50);
        await next("job", (m) => m.job.phase === "done" && m.job.libraryId === f.id, mark).finally(() => clearInterval(tc));
        await until(() => driver.lastStatus?.state === "Idle", 5000, "idle");
      }
      const rep = await next("suggestions", (m) => m.suggestions.some((s) => s.trigger === "file_repeat"));
      const repeat = rep.suggestions.find((s) => s.trigger === "file_repeat")!;
      expect(repeat.body).toMatch(/^You ran bracket-op1-face-profile\.nc at \d\d:\d\d and \d\d:\d\d, and op2-flip-face in between\./);
      expect(typeof repeat.context["from"]).toBe("number");

      mark = msgs.length;
      send({ type: "suggestionAct", id: repeat.id, actionId: "primary" });
      send({ type: "draftFromSession", from: undefined, to: undefined });
      const sd: ProcessDraft = (await next("draft", (m) => m.draft.origin.kind === "session", mark)).draft;
      expect(sd.ops.map((o) => [o.op.kind, o.op.title])).toEqual([
        ["manual", "Load and clamp the stock"],
        ["cut", "Face and profile"],
        ["cut", "Face"],
      ]);
      expect(sd.timeline?.map((i) => i.kind)).toEqual(["home", "file", "file", "file"]);
      expect(sd.timeline?.[3]?.detail).toMatch(/piece 2\?$/);

      mark = msgs.length;
      send({ type: "draftUpdate", draft: { ...sd, name: "Bracket" } });
      await next("draft", (m) => m.draft.id === sd.id && m.draft.name === "Bracket", mark);
      send({ type: "draftSave", draftId: sd.id });
      const saved2 = await next("draftSaved", (m) => m.draftId === sd.id, mark);
      expect(saved2.partId).toBe("bracket");
      await next("openPart", (m) => m.partId === "bracket", mark);
      await next("parts", (m) => m.parts.some((p) => p.id === "bracket"), mark);
      const cwd2 = pr.projects.parts.path("bracket");
      expect(readFileSync(join(cwd2, "gcode/bracket-op1-face-profile.nc"))).toEqual(Buffer.from(library.bytes(op1.id)));
      expect(pr.projects.processes.forPart("bracket")[0]?.ops.map((o) => o.kind)).toEqual(["manual", "cut", "cut"]);
      // The journal says which file ran.
      expect(store.page({ before: undefined, limit: 10, type: "file.play", source: undefined }).map((e) => (e.payload as { md5: string }).md5)).toEqual([op1.md5, op2.md5, op1.md5]);
      // Let the parts module's async broadcasts settle before teardown closes the store.
      await next("part", (m) => m.part.id === "bracket" && m.part.processes.length > 0, mark);
      await new Promise((r) => setTimeout(r, 300));
    },
    60_000,
  );
});
