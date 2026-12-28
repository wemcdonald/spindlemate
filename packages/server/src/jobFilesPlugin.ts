/**
 * Agent wiring for files and runs (jobFiles.ts).
 *
 * WS: `library` when an agent saves a file, `loadFile` when it loads one in Will's job strip.
 * Copilot and MCP: save_gcode, sd_upload, load_job (no approval: nothing moves) and run_prepare
 * (uploads, loads, and returns the `play` line for one plan step Will approves).
 */
import { z } from "zod";
import type { ServerMessage } from "@spindlemate/protocol";
import type { AppExtension } from "./app.js";
import type { CopilotTool } from "./copilot/copilot.js";
import type { ToolOutcome } from "./copilot/tools.js";
import type { JobFiles } from "./jobFiles.js";
import type { Library } from "./library.js";
import type { McpTool } from "./mcp/server.js";

export function registerJobFiles(svc: JobFiles, library: Library, broadcast: (m: ServerMessage) => void): AppExtension {
  svc.on("library", () => broadcast({ type: "library", files: library.list() }));
  svc.on("load", (f) => broadcast({ type: "loadFile", id: f.id, name: f.name }));
  return {
    async handle() {
      return false;
    },
  };
}

async function run<T>(fn: () => T | Promise<T>): Promise<ToolOutcome> {
  try {
    return { ok: true, result: await fn() };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}
function parse<S extends z.ZodType>(schema: S, input: unknown): z.output<S> {
  const p = schema.safeParse(input ?? {});
  if (!p.success) throw new Error(`Invalid input: ${z.prettifyError(p.error)}`);
  return p.data;
}

const fileArg = z.string().min(1).describe("Library file id or name, or its SD path (/sd/gcodes/<name>)");

const DESC = {
  save:
    "Save G-code to the server library (Files panel), e.g. a file you wrote or edited. Returns its id, name and the interpreter's stats (bounds, time, tools, warnings). The same name and content again returns the existing file. Nothing to approve; the machine is not touched. To put it on the machine, sd_upload or run_prepare.",
  upload:
    "Copy a LIBRARY file to the machine's SD card. A name picks the newest library file of that name, which may be an old copy: for a file in the open Part use part_gcode_to_machine, which sends the Part's committed version. The result gives the md5 and size sent; check they're the file you meant. Copies to the SD card (/sd/gcodes/<name>; spaces and ? & ! ~ become _). MD5 check first, so an identical file is not re-sent; a different file of that name is replaced (the result says so). Nothing to approve; refused while a job or plan runs.",
  load:
    "Load a library file in Will's job strip and draw its toolpath on the bed: the file the Run button would start. Changes only Will's screen. Nothing to approve.",
  prepare:
    "Prepare to run a library file as a job: uploads it to the SD card if missing (MD5 check), loads it in Will's job strip, and returns `lines` for ONE plan step (`play /sd/gcodes/<name>`, after a work offset select when `wcs` is given) plus `notes` to act on first (homing, tool change, tools on hand, leveling, work offset). " +
    "Propose the lines as one step (propose_plan, or submit_plan over MCP): Will approves it, then the job runs and shows in the job strip like one started from Run. Moves nothing itself. The machine must be Idle.",
};

function tools<T>(make: <S extends z.ZodObject>(name: string, description: string, schema: S, fn: (i: z.output<S>) => unknown) => T, svc: JobFiles): T[] {
  return [
    make("save_gcode", DESC.save, z.object({ name: z.string().min(1).max(120).describe("File name, e.g. facing-60x40.nc"), content: z.string().min(1).describe("The G-code") }), (i) => {
      const { file, existed } = svc.save(i.name, i.content);
      return { id: file.id, name: file.name, size: file.size, md5: file.md5, existed, stats: file.stats ?? { unavailable: "The interpreter could not analyse this file" } };
    }),
    make("sd_upload", DESC.upload, z.object({ file: fileArg }), async (i) => {
      const r = await svc.upload(i.file);
      return { file: { id: r.file.id, name: r.file.name, md5: r.file.md5, size: r.file.size, addedAt: new Date(r.file.addedAt).toISOString() }, sdPath: r.sdPath, sent: r.sent, replaced: r.replaced, note: r.sent ? undefined : "The card already had this exact file (MD5 match)" };
    }),
    make("load_job", DESC.load, z.object({ file: fileArg }), (i) => {
      const f = svc.load(i.file);
      return { loaded: { id: f.id, name: f.name }, estimatedSec: f.stats?.estimatedSec, tools: f.stats?.tools };
    }),
    make(
      "run_prepare",
      DESC.prepare,
      z.object({ file: fileArg, wcs: z.enum(["G54", "G55", "G56", "G57", "G58", "G59"]).optional().describe("Select this work offset before playing (default: the file's own, else the active one)") }),
      (i) => svc.prepareRun(i.file, i.wcs),
    ),
  ];
}

export function copilotJobFileTools(svc: JobFiles): CopilotTool[] {
  return tools((name, description, schema, fn): CopilotTool => ({ name, description, schema, call: (input) => run(() => fn(parse(schema, input))) }), svc);
}

export function mcpJobFileTools(svc: JobFiles): McpTool[] {
  return tools((name, description, schema, fn): McpTool => ({ name, description, schema, call: (input) => run(() => fn(parse(schema, input))) }), svc);
}
