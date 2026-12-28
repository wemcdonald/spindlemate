/**
 * WS + REST for parts, processes, runs, human requests and the AI lock.
 *
 * Handles every ProjectClientMessage except offsetUndo / explainReadout / probeCheck /
 * probeRegister (machine-state module). onConnect sends parts, openPart, runs, humanRequests and
 * aiLock (plus the open part's detail and process).
 *
 * REST: GET /api/parts, /api/parts/:id, /api/parts/:id/file?path=, /api/parts/:id/files/<path> (raw, typed, ETag), /api/runs, /api/runs/:id
 */
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { FastifyInstance } from "fastify";
import type { ClientMessage, CopilotConversationSummary, CopilotDisplayMessage, LibraryFile, Process, ServerMessage } from "@spindlemate/protocol";
import type { AppExtension } from "../app.js";
import { ProcessError } from "./process.js";
import { saveProcessChecked } from "./processSave.js";
import type { Projects } from "./index.js";

export interface ProjectsWiring {
  broadcast: (m: ServerMessage) => void;
  log?: (source: string, type: string, payload: unknown) => void;
  /** The copilot conversation for a part's agent, sent when the part is opened. */
  conversation?: (id: string) => { conversation: CopilotConversationSummary; messages: CopilotDisplayMessage[] } | undefined;
  /** G-code library listing (cut ops add their files to it). */
  library?: () => LibraryFile[];
}

const CONTENT_TYPES: Record<string, string> = {
  stl: "model/stl",
  obj: "model/obj",
  glb: "model/gltf-binary",
  gltf: "model/gltf+json",
  "3mf": "model/3mf",
  step: "model/step",
  stp: "model/step",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  pdf: "application/pdf",
  json: "application/json",
  bin: "application/octet-stream",
};

/** Content type by extension; text for docs/G-code, octet-stream otherwise. SVG is served as text (no script execution). */
export function contentTypeOf(path: string): string {
  const ext = /\.([A-Za-z0-9]+)$/.exec(path)?.[1]?.toLowerCase() ?? "";
  if (CONTENT_TYPES[ext]) return CONTENT_TYPES[ext];
  if (/^(md|txt|ya?ml|csv|nc|gcode|ngc|tap|cnc|py|scad|svg)$/.test(ext)) return "text/plain; charset=utf-8";
  return "application/octet-stream";
}

const OTHER_AGENT =new Set<ClientMessage["type"]>(["offsetUndo", "explainReadout", "probeCheck", "probeRegister"]);

export function registerProjects(app: FastifyInstance, p: Projects, w: ProjectsWiring): AppExtension {
  const { broadcast } = w;
  const notify = (level: "info" | "success" | "warning" | "error", title: string, body: string | undefined, topic?: string) => {
    w.log?.("server", "notify", { level, title, body, topic });
    broadcast({ type: "notify", level, title, body, ...(topic ? { topic } : {}) });
  };
  const sendParts = async () => broadcast({ type: "parts", parts: await p.parts.list() });
  const sendOpenPart = async (send: (m: ServerMessage) => void) => {
    const id = p.agents.openPart;
    send({ type: "openPart", partId: id });
    if (!id || !p.parts.exists(id)) return;
    send({ type: "part", part: await p.parts.detail(id) });
    const proc = p.processes.forPart(id)[0];
    if (proc) send({ type: "process", process: proc });
    const convId = p.agents.conversationFor(id);
    const conv = convId ? w.conversation?.(convId) : undefined;
    if (conv) send({ type: "conversation", ...conv });
  };
  const safe = (fn: () => Promise<void>) => void fn().catch((e: unknown) => notify("error", "Parts", e instanceof Error ? e.message : String(e)));

  p.parts.on("changed", (id) =>
    safe(async () => {
      await sendParts();
      if (id === p.agents.openPart && p.parts.exists(id)) broadcast({ type: "part", part: await p.parts.detail(id) });
    }),
  );
  // open runs follow the new version themselves (RunEngine.followProcess) and say so
  p.parts.on("process", (proc) => broadcast({ type: "process", process: proc }));
  p.runs.on("run", (run) => broadcast({ type: "run", run }));
  p.runs.on("requests", (requests) => broadcast({ type: "humanRequests", requests }));
  p.runs.on("notify", notify);
  p.runs.on("resolved", (topic) => broadcast({ type: "notifyResolved", topic }));
  p.runs.on("library", () => {
    if (w.library) broadcast({ type: "library", files: w.library() });
  });
  p.lock.on("lock", (lock) => broadcast({ type: "aiLock", lock }));
  p.agents.on("openPart", () => safe(() => sendOpenPart(broadcast)));

  app.get("/api/parts", async () => p.parts.list());
  app.get<{ Params: { id: string } }>("/api/parts/:id", async (req, reply) => {
    if (!p.parts.exists(req.params.id)) return reply.code(404).send({ error: "not found" });
    return p.parts.detail(req.params.id);
  });
  app.get<{ Params: { id: string }; Querystring: { path?: string } }>("/api/parts/:id/file", async (req, reply) => {
    if (!p.parts.exists(req.params.id)) return reply.code(404).send({ error: "not found" });
    try {
      const bytes = p.parts.readWorking(req.params.id, String(req.query.path ?? ""));
      return reply.type("text/plain; charset=utf-8").send(bytes);
    } catch (e) {
      return reply.code(400).send({ error: (e as Error).message });
    }
  });
  // Raw part file (3D models, images, docs) with its content type; ETag = md5 of the bytes.
  app.get<{ Params: { id: string; "*": string } }>("/api/parts/:id/files/*", async (req, reply) => {
    if (!p.parts.exists(req.params.id)) return reply.code(404).send({ error: "not found" });
    let bytes: Buffer;
    try {
      bytes = p.parts.readWorking(req.params.id, req.params["*"]);
    } catch (e) {
      const msg = (e as Error).message;
      return reply.code(/^No file/.test(msg) ? 404 : 400).send({ error: msg });
    }
    const etag = `"${createHash("md5").update(bytes).digest("hex")}"`;
    void reply.header("etag", etag).header("cache-control", "no-cache").header("x-content-type-options", "nosniff");
    const inm = req.headers["if-none-match"];
    if (typeof inm === "string" && inm.split(",").some((t) => t.trim() === etag || t.trim() === `W/${etag}`)) return reply.code(304).send();
    return reply.type(contentTypeOf(req.params["*"])).send(bytes);
  });
  app.get("/api/runs", async () => p.runs.list(50));
  app.get<{ Params: { id: string } }>("/api/runs/:id", async (req, reply) => p.runs.get(req.params.id) ?? reply.code(404).send({ error: "not found" }));

  const saveProcess = (proc: Process): Promise<Process> => saveProcessChecked(p, proc, "ui");

  return {
    onConnect(send) {
      void (async () => {
        send({ type: "parts", parts: await p.parts.list() });
        await sendOpenPart(send);
        send({ type: "runs", runs: p.runs.list(20) });
        send({ type: "humanRequests", requests: p.runs.requests() });
        send({ type: "aiLock", lock: p.lock.state });
      })().catch(() => undefined);
    },
    async handle(m: ClientMessage, reply) {
      if (OTHER_AGENT.has(m.type)) return false;
      switch (m.type) {
        case "partsList":
          reply({ type: "parts", parts: await p.parts.list() });
          return true;
        case "partOpen":
          if (m.partId !== undefined && !p.parts.exists(m.partId)) throw new Error(`No part ${m.partId}`);
          p.agents.open(m.partId);
          return true;
        case "partCreate": {
          const d = await p.parts.create(m.name);
          p.agents.open(d.id);
          notify("success", `Created part ${d.name}`, `Local repo data/parts/${d.id}`);
          return true;
        }
        case "partImport": {
          const d = await p.parts.import(m.url, m.branch);
          p.agents.open(d.id);
          notify("success", `Imported ${d.name}`, d.origin.kind === "git" ? `Tracking ${d.origin.branch}` : undefined);
          return true;
        }
        case "partFetch": {
          const updates = await p.parts.fetch(m.partId);
          broadcast({ type: "partUpdates", updates });
          return true;
        }
        case "partPull": {
          const r = await p.parts.pull(m.partId);
          broadcast({ type: "partUpdates", updates: { ...r.updates, commits: [], changedFiles: [], affectsOps: [] } });
          const what = r.mode === "up_to_date" ? "Already up to date" : `${r.updates.commits.length} commit(s), ${r.updates.changedFiles.length} file(s) (${r.mode.replace("_", "-")})`;
          notify(r.processError ? "warning" : "success", `Pulled ${m.partId}`, `${what}${r.newVersion && r.process ? `. New process version ${r.process.version}.` : ""}${r.processError ? ` process.yaml: ${r.processError}` : ""}`);
          return true;
        }
        case "partPush": {
          const r = await p.parts.push(m.partId);
          notify("success", `Pushed ${m.partId}`, `${r.pushed} commit(s) to origin/controller`);
          return true;
        }
        case "partFact":
          await p.parts.addFact(m.partId, m.text, m.tags, "ui");
          return true;
        case "processSave": {
          try {
            const saved = await saveProcess(m.process);
            broadcast({ type: "process", process: saved });
          } catch (e) {
            if (e instanceof ProcessError) reply({ type: "notify", level: "error", title: "Process not saved", body: e.issues.join("\n") });
            else throw e;
          }
          return true;
        }
        case "runCreate": {
          const run = p.runs.createRun({ processId: m.processId, quantity: m.quantity, order: m.order, name: m.name, scope: m.scope });
          reply({ type: "run", run });
          if (m.startAt) await p.runs.startFrom(run.id, 1, m.startAt.opId, m.startAt.earlier, "ui");
          else if (m.start) await p.runs.startRun(run.id);
          return true;
        }
        case "opStartFrom":
          await p.runs.startFrom(m.runId, m.piece, m.opId, m.earlier, "ui");
          return true;
        case "opRedoFrom":
          await p.runs.redoFrom(m.runId, m.piece, m.opId, "ui");
          return true;
        case "runReopen":
          await p.runs.reopenRun(m.runId, "ui");
          return true;
        case "runSetAside": {
          const r = await p.runs.setAside("ui");
          const what = [r.paused.length ? `Paused ${r.paused.join(", ")}` : "", r.dropped ? `dropped ${r.dropped} waiting request${r.dropped === 1 ? "" : "s"}` : ""].filter(Boolean).join("; ");
          const still = r.stillRunning.length ? ` A step is still running in ${r.stillRunning.join(", ")}: Stop halts the machine.` : "";
          reply({ type: "notify", level: "info", title: "Set aside", body: `${what || "Nothing was waiting"}. The machine wasn't touched.${still} Resume a run from its Part.` });
          return true;
        }
        case "runFocus":
          await p.runs.setFocus(m.runId, { setupId: m.setupId, pieces: m.pieces });
          return true;
        case "opCheck": {
          const r = await p.runs.checkOp(m.runId, m.piece, m.opId);
          reply({ type: "opCheck", runId: m.runId, piece: m.piece, opId: m.opId, ...r });
          return true;
        }
        case "opGoto":
          await p.runs.gotoOp(m.runId, m.piece, m.opId, "ui", { acknowledge: m.acknowledge });
          return true;
        case "runStart":
          await p.runs.startRun(m.runId);
          return true;
        case "runPause":
          await p.runs.pauseRun(m.runId);
          return true;
        case "runAbort":
          await p.runs.abortRun(m.runId);
          return true;
        case "runAdoptProcess":
          await p.runs.adoptProcess(m.runId, m.version);
          return true;
        case "opStart":
          await p.runs.startOp(m.runId, m.piece, m.opId, "ui", { acknowledge: m.acknowledge });
          return true;
        case "opChecklistDone":
          await p.runs.checklistDone(m.runId, m.piece, m.opId);
          return true;
        case "opMeasure":
          await p.runs.measure(m.runId, m.piece, m.opId, m.values, "ui");
          return true;
        case "opApproveAdjust":
          await p.runs.approveAdjust(m.runId, m.piece, m.opId);
          return true;
        case "opAlignContinue":
          await p.runs.alignContinue(m.runId, m.piece, m.opId);
          return true;
        case "opAlignDone":
          await p.runs.alignDone(m.runId, m.piece, m.opId);
          return true;
        case "opCheckAnswer":
          await p.runs.checkAnswer(m.runId, m.piece, m.opId, m.ok);
          return true;
        case "opOverride":
          await p.runs.override(m.runId, m.piece, m.opId, m.reason, "ui");
          return true;
        case "opRetry":
          await p.runs.retry(m.runId, m.piece, m.opId);
          return true;
        case "opMark":
          await p.runs.mark(m.opId, m.status, m.note ?? "", "ui", { runId: m.runId, piece: m.piece });
          return true;
        case "opMarkAnswer":
          await p.runs.answerMark(m.runId, m.piece, m.opId, m.ok);
          return true;
        case "pieceScrap":
          await p.runs.scrapPiece(m.runId, m.piece, m.reason);
          return true;
        case "aiLockRelease":
          p.lock.release("ui");
          return true;
        case "aiLockTake":
          p.lock.take(p.agents.liveHolder(m.holder), "ui");
          return true;
        default:
          return false;
      }
    },
  };
}
