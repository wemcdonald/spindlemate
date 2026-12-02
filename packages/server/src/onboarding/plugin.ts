/**
 * Onboarding wiring: the draft service and the suggestions engine as one AppPlugin.
 *
 * - Handles every OnboardingClientMessage (draftFromPart, draftFromSession, draftUpdate,
 *   draftAnswer, draftSave, draftDiscard, suggestionsList, suggestionAct). Draft failures reply
 *   `draftError` with a plain message.
 * - Logs `file.play` (library id, md5, Part run or not) when a job starts, so the journal says
 *   exactly which file ran.
 * - Feeds the suggestions engine from the journal: the last 24 h on start, then new rows by polling
 *   (the store has no change feed). Opening a Part (or importing one) checks repo_without_process.
 * - Sends the live suggestions on connect and broadcasts them on every change.
 */
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { JobPhase, JobState, ServerMessage } from "@mc/protocol";
import type { AppExtension, AppPlugin } from "../app.js";
import type { Provider } from "../copilot/provider.js";
import type { Projects } from "../projects/index.js";
import type { Settings } from "../settings.js";
import type { EventRow, Store } from "../store.js";
import { basename } from "./gcodeText.js";
import { DraftError, DraftService, journalEvents, libraryLookup, type DraftLibrary } from "./service.js";
import { SuggestionEngine, type PartInfo } from "./suggestions.js";
import { defaultSpan, sessionTimeline } from "./timeline.js";

export interface OnboardingDeps {
  store: Store;
  settings: Pick<Settings, "get" | "set" | "publicView">;
  library: DraftLibrary;
  jobs: { state: JobState; on(event: "job", fn: (j: JobState) => void): unknown };
  projects: Projects;
  /** The AI provider for the copilot pass, or undefined when none is configured. */
  provider?: () => Provider | undefined;
  pollMs?: number;
  refineTimeoutMs?: number;
}

export interface Onboarding {
  drafts: DraftService;
  suggestions: SuggestionEngine;
  /** Read new journal rows into the suggestions engine now (the timer does this every pollMs). */
  poll(): void;
  plugin: AppPlugin;
  close(): void;
}

const ACTIVE = new Set<JobPhase>(["uploading", "starting", "running", "paused", "toolchange"]);
const DAY = 24 * 3600_000;

function countFiles(dir: string): { gcode: number; readme: boolean } {
  let gcode = 0;
  let readme = false;
  const walk = (d: string, depth: number) => {
    if (depth > 6) return;
    let entries: import("node:fs").Dirent[];
    try {
      entries = readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.isDirectory()) {
        if (e.name !== ".git" && e.name !== "node_modules") walk(join(d, e.name), depth + 1);
      } else if (/\.(nc|gcode|ngc|tap)$/i.test(e.name)) gcode++;
      else if (depth === 0 && /^readme(\.[a-z]+)?$/i.test(e.name)) readme = true;
    }
  };
  walk(dir, 0);
  return { gcode, readme };
}

export function createOnboarding(o: OnboardingDeps): Onboarding {
  const { store, settings, projects } = o;
  const log = (source: string, type: string, payload: unknown) => store.log(source, type, payload);
  let broadcast: (m: ServerMessage) => void = () => undefined;
  const runActive = () => projects.runs.open().some((r) => r.status === "active");
  const lookup = libraryLookup(o.library);

  const drafts = new DraftService({
    parts: projects.parts,
    processes: projects.processes,
    library: o.library,
    store,
    ...(o.provider ? { provider: o.provider } : {}),
    openPart: (id) => projects.agents.open(id),
    log,
    ...(o.refineTimeoutMs !== undefined ? { refineTimeoutMs: o.refineTimeoutMs } : {}),
  });

  const partInfo = (id: string): PartInfo | undefined => {
    if (!projects.parts.exists(id)) return undefined;
    const dir = projects.parts.path(id);
    const m = projects.parts.manifest(id);
    return { name: m.name, hasProcess: existsSync(join(dir, m.process ?? "process.yaml")), ...countFiles(dir) };
  };

  const suggestions = new SuggestionEngine({
    db: store.db,
    features: () => settings.get("features"),
    setFeatures: (f) => {
      settings.set("features", f);
      log("ui", "settings_changed", { key: "features" });
      broadcast({ type: "settings", settings: settings.publicView() });
    },
    runActive,
    partInfo,
    span: (at) => defaultSpan(sessionTimeline(journalEvents(store, at - DAY, at), { library: lookup })),
    onChange: (list) => broadcast({ type: "suggestions", suggestions: list }),
    log,
  });

  // Which file ran, exactly (the play command alone only names the SD path).
  let lastPhase: JobPhase = o.jobs.state.phase;
  o.jobs.on("job", (j) => {
    // Logged as the job starts (after any upload), just before the play command.
    const started = j.phase === "starting" && (lastPhase === "uploading" || !ACTIVE.has(lastPhase));
    lastPhase = j.phase;
    if (!started || !j.path) return;
    const f = j.libraryId ? o.library.get(j.libraryId) : undefined;
    log("server", "file.play", { path: j.path, libraryId: j.libraryId, name: f?.name ?? basename(j.path), md5: f?.md5, partRun: runActive() });
  });

  // Journal -> suggestions: replay the last day, then poll for new rows.
  const maxId = () => (store.db.prepare("SELECT MAX(id) AS m FROM events").get() as { m: number | null }).m ?? 0;
  let lastId = maxId();
  suggestions.replay(journalEvents(store, Date.now() - DAY, Date.now()).filter((r) => r.id <= lastId));
  const poll = () => {
    const rows = store.db.prepare("SELECT * FROM events WHERE id > ? ORDER BY id LIMIT 2000").all(lastId) as { id: number; ts: number; source: string; type: string; payload: string }[];
    for (const r of rows) {
      lastId = r.id;
      let payload: unknown;
      try {
        payload = JSON.parse(r.payload);
      } catch {
        payload = undefined;
      }
      try {
        suggestions.ingest({ ...r, payload } as EventRow);
      } catch {
        /* one bad row must not stop the feed */
      }
    }
  };
  const timer = setInterval(poll, o.pollMs ?? 1000);
  timer.unref?.();
  projects.agents.on("openPart", (id) => {
    if (id) suggestions.partOpened(id);
  });

  const plugin: AppPlugin = async (app, ctx) => {
    broadcast = ctx.broadcast;
    app.addHook("onClose", async () => clearInterval(timer));
    const ext: AppExtension = {
      onConnect(send) {
        send({ type: "suggestions", suggestions: suggestions.list() });
      },
      async handle(m, reply) {
        const draftId = "draftId" in m ? m.draftId : m.type === "draftUpdate" ? m.draft.id : undefined;
        const fail = (e: unknown) => reply({ type: "draftError", draftId: e instanceof DraftError ? (e.draftId ?? draftId) : draftId, message: (e as Error).message });
        switch (m.type) {
          case "draftFromPart": {
            try {
              const d = drafts.fromPart(m.partId);
              reply({ type: "draft", draft: d });
              void drafts
                .refine(d.id)
                .then((better) => {
                  if (better) reply({ type: "draft", draft: better });
                })
                .catch(() => undefined);
            } catch (e) {
              fail(e);
            }
            return true;
          }
          case "draftFromSession":
            try {
              reply({ type: "draft", draft: drafts.fromSession(m.from, m.to) });
            } catch (e) {
              fail(e);
            }
            return true;
          case "draftUpdate":
            try {
              reply({ type: "draft", draft: drafts.update(m.draft) });
            } catch (e) {
              fail(e);
            }
            return true;
          case "draftAnswer":
            try {
              reply({ type: "draft", draft: drafts.answer(m.draftId, m.questionId, m.optionId) });
            } catch (e) {
              fail(e);
            }
            return true;
          case "draftSave":
            try {
              const name = drafts.get(m.draftId)?.name;
              const r = await drafts.save(m.draftId);
              reply({ type: "draftSaved", draftId: m.draftId, partId: r.partId });
              log("server", "notify", { level: "success", title: `Saved ${name ?? r.partId}`, body: `${r.process.ops.length} steps in process.yaml (v${r.process.version}), committed on the controller branch` });
              broadcast({ type: "notify", level: "success", title: `Saved ${name ?? r.partId}`, body: `${r.process.ops.length} steps in process.yaml (v${r.process.version}), committed on the controller branch` });
            } catch (e) {
              fail(e);
            }
            return true;
          case "draftDiscard":
            drafts.discard(m.draftId);
            return true;
          case "suggestionsList":
            reply({ type: "suggestions", suggestions: suggestions.list() });
            return true;
          case "suggestionAct":
            suggestions.act(m.id, m.actionId);
            return true;
          default:
            return false;
        }
      },
    };
    return ext;
  };

  return { drafts, suggestions, poll, plugin, close: () => clearInterval(timer) };
}
