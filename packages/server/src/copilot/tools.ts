/**
 * Read tools shared by the copilot and the MCP server, plus the plan input schema used by
 * `propose_plan` (copilot) and `submit_plan` (MCP). One registry, two front ends.
 */
import { z } from "zod";
import {
  accessoryState,
  alarmInfo,
  escapePath,
  isReadOnlyCommand,
  jobSecondsLeft,
  RECOVERY_TEXT,
  type ConnectionState,
  type Diagnose,
  type FileEntry,
  type JobState,
  type MachineStatus,
  type OffsetChange,
  type Plan,
  type ProbeState,
  type ReadoutExplanation,
  type ToolState,
} from "@spindlemate/protocol";
import type { Library } from "../library.js";
import type { Store } from "../store.js";

/** What the read tools need. Optional pieces are honestly optional (other agents add them). */
export interface ToolDeps {
  machine: {
    readonly connection: ConnectionState;
    readonly lastStatus: MachineStatus | undefined;
    readonly lastDiagnose: Diagnose | undefined;
  };
  store: Store;
  library: Library;
  plans: { get(id: string): Plan | undefined; list(limit?: number): Plan[]; readonly active: Plan | undefined };
  /** `ls -s <dir>` on the machine SD card. Undefined when not wired. */
  listSdFiles?: (dir: string) => Promise<FileEntry[]>;
  /** Parsed work offsets (driver.readOffsets, being added by another agent). */
  readOffsets?: () => Promise<object | undefined>;
  /** Current job state (which file is loaded/running). */
  job?: () => JobState;
  /** Tool/probe state, offset change journal and readout explanations (MachineStateService). */
  machineState?: MachineStateView;
  /** Send one command on the read-only allowlist and return its reply lines. Undefined when not wired. */
  readCommand?: (line: string) => Promise<string[]>;
}

/** What the read tools use from MachineStateService. */
export interface MachineStateView {
  readonly tool: ToolState;
  readonly probe: ProbeState;
  explainReadout(axis: "x" | "y" | "z" | "a"): Promise<ReadoutExplanation>;
  changes(f: { limit?: number; targets?: string[]; sinceMs?: number }): OffsetChange[];
}

export interface JsonSchema {
  type: "object";
  properties?: Record<string, unknown>;
  required?: string[];
  [k: string]: unknown;
}

export interface ToolSpec {
  name: string;
  description: string;
  inputSchema: JsonSchema;
}

export type ToolOutcome = { ok: true; result: unknown } | { ok: false; error: string };

/** A tool with its input type erased; `call` validates input before running. */
export interface AnyTool {
  name: string;
  description: string;
  schema: z.ZodType;
  call(deps: ToolDeps, rawInput: unknown): Promise<ToolOutcome>;
}

export function defineTool<S extends z.ZodType>(t: {
  name: string;
  description: string;
  schema: S;
  run: (deps: ToolDeps, input: z.output<S>) => Promise<unknown>;
}): AnyTool {
  return {
    name: t.name,
    description: t.description,
    schema: t.schema,
    async call(deps, rawInput) {
      const parsed = t.schema.safeParse(rawInput ?? {});
      if (!parsed.success) return { ok: false, error: `Invalid input for ${t.name}: ${z.prettifyError(parsed.error)}` };
      try {
        return { ok: true, result: await t.run(deps, parsed.data) };
      } catch (e) {
        return { ok: false, error: e instanceof Error ? e.message : String(e) };
      }
    },
  };
}

/** JSON schema for a zod object schema, cleaned up for LLM tool definitions. */
export function jsonSchemaOf(schema: z.ZodType): JsonSchema {
  const js = z.toJSONSchema(schema, { io: "input", unrepresentable: "any" }) as Record<string, unknown>;
  delete js["$schema"];
  return { ...js, type: "object" } as JsonSchema;
}

export function specOf(t: Pick<AnyTool, "name" | "description" | "schema">): ToolSpec {
  return { name: t.name, description: t.description, inputSchema: jsonSchemaOf(t.schema) };
}

// ---------------------------------------------------------------------------
// Plan input (propose_plan / submit_plan)
// ---------------------------------------------------------------------------

const captureSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("probe"), name: z.string().min(1), axis: z.enum(["x", "y", "z"]) }).describe("Last probe contact on this axis, machine coords"),
  z.object({ kind: z.literal("position"), name: z.string().min(1), frame: z.enum(["machine", "work"]) }).describe("Position after the step"),
  z.object({ kind: z.literal("wcs"), name: z.string().min(1), wcs: z.string().regex(/^G5[4-9](\.\d)?$/) }).describe("Offsets of a WCS after the step"),
]);

const stepSchema = z.object({
  description: z.string().min(1).describe("Plain English: what this step does and why. One sentence or two."),
  gcode: z.array(z.string()).describe("G-code / console lines sent in order. Empty only for a step that just waits for Will (waitFor)."),
  risk: z.enum(["low", "medium", "high"]).optional().describe("Your own risk guess. Advisory; the server's classifier decides."),
  expect: z.string().optional().describe("What should be true after the step"),
  confirmPrompt: z.string().optional().describe("Plain-English question shown if this step needs Will's confirmation"),
  waitFor: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Pause before this step until Will presses Continue, in every approval mode, showing this text: what Will should do first (\"Push the probe tip and hold it, then press Continue\"). With no gcode the step is just that pause.",
    ),
  capture: captureSchema.optional().describe("Value to record once the step finishes"),
}).refine((s) => s.gcode.length > 0 || s.waitFor !== undefined, { message: "a step needs gcode, or waitFor for a step that only waits for Will", path: ["gcode"] });

export const planInputSchema = z.object({
  title: z.string().min(1).describe("Short title, e.g. 'Measure rod length'"),
  summary: z.string().describe("One or two sentences on what the plan does"),
  steps: z.array(stepSchema).min(1).max(40),
  forOp: z
    .object({
      opId: z.string().min(1).describe("The Part step's op id, e.g. 'op40'"),
      runId: z.string().optional().describe("Default: the open run that has this step"),
      piece: z.number().int().min(1).optional().describe("Default: the run's current piece"),
    })
    .optional()
    .describe("The Part step this plan does. When the plan ends cleanly, the run marks that step done with the plan's captures, so the run stays in step with what really happened. Set it whenever a plan does a step of the open Part's process."),
  repeatOf: z
    .string()
    .optional()
    .describe("Id of an earlier plan (from this conversation) that this one repeats with small changes. The server checks it: same steps and lines, X/Y within 2 mm, Z within 0.5 mm, feeds no faster, same tool, tool length and work origin, the earlier plan done within 2 h and no alarm since. A verified repeat skips the confirms the original had. Say what changed in the summary."),
  autoStart: z
    .boolean()
    .optional()
    .describe("Only when Will's latest message asks you to just run the repeat ('again, just do it'). The server starts it without an approval click if the repeat is verified, has 2+ clean runs, and Settings allow it; otherwise it waits for approval as usual."),
});

export type PlanInputParsed = z.output<typeof planInputSchema>;

/** Strip undefined optionals so the result matches PlanInput under exactOptionalPropertyTypes. */
export function toPlanInput(p: PlanInputParsed): import("@spindlemate/protocol").PlanInput {
  return {
    title: p.title,
    summary: p.summary,
    steps: p.steps.map((s) => ({
      description: s.description,
      gcode: s.gcode,
      ...(s.risk !== undefined ? { risk: s.risk } : {}),
      ...(s.expect !== undefined ? { expect: s.expect } : {}),
      ...(s.confirmPrompt !== undefined ? { confirmPrompt: s.confirmPrompt } : {}),
      ...(s.waitFor !== undefined ? { waitFor: s.waitFor } : {}),
      ...(s.capture !== undefined ? { capture: s.capture } : {}),
    })),
    ...(p.forOp !== undefined ? { forOp: p.forOp } : {}),
    ...(p.repeatOf !== undefined ? { repeatOf: p.repeatOf } : {}),
    ...(p.autoStart !== undefined ? { autoStart: p.autoStart } : {}),
  };
}

// ---------------------------------------------------------------------------
// Compact views
// ---------------------------------------------------------------------------

const r3 = (n: number | undefined) => (n === undefined || !Number.isFinite(n) ? undefined : Math.round(n * 1000) / 1000);
const xyz = (a: { x: number; y: number; z: number; a?: number | undefined }) => ({ x: r3(a.x), y: r3(a.y), z: r3(a.z), ...(a.a !== undefined && Number.isFinite(a.a) ? { a: r3(a.a) } : {}) });

export function statusView(deps: ToolDeps) {
  const s = deps.machine.lastStatus;
  const alarm = s?.haltReason !== undefined && s.haltReason !== 0 ? alarmInfo(s.haltReason) : undefined;
  return {
    connection: deps.machine.connection,
    state: s?.state,
    machinePosition: s ? xyz(s.mpos) : undefined,
    workPosition: s ? xyz(s.wpos) : undefined,
    tool: s?.tool ? { number: s.tool.number, lengthOffset: r3(s.tool.tlo) } : undefined,
    spindle: s?.spindle ? { rpm: s.spindle.current, targetRpm: s.spindle.target, overridePct: s.spindle.overridePct } : undefined,
    feed: s?.feed ? { current: s.feed.current, target: s.feed.target, overridePct: s.feed.overridePct } : undefined,
    progress: s?.progress ? { lines: s.progress.lines, percent: s.progress.percent, elapsedSec: s.progress.elapsedSec } : undefined,
    alarm: alarm ? { code: alarm.code, meaning: alarm.meaning, recovery: RECOVERY_TEXT[alarm.recovery] } : undefined,
    units: s?.config ? (s.config.inch ? "inch" : "mm") : undefined,
    // Dust and air helpers and the probe laser (undefined = not reported yet)
    helpers: accessoryState(s, deps.machine.lastDiagnose),
    job: jobView(deps.job?.(), s?.progress?.lines),
  };
}

/** The job without its estimate curve (too long for context), with the estimated time left instead. */
function jobView(j: JobState | undefined, line: number | undefined) {
  if (!j) return undefined;
  const { estimate, ...rest } = j;
  if (!estimate) return rest;
  return { ...rest, estimatedSec: estimate.totalSec, secondsLeft: line !== undefined && ACTIVE_JOB.has(j.phase) ? Math.round(jobSecondsLeft(estimate, line)) : undefined };
}

const ACTIVE_JOB: ReadonlySet<JobState["phase"]> = new Set(["running", "paused", "toolchange"]);

export function diagnoseView(d: Diagnose | undefined) {
  if (!d) return undefined;
  return { rssi: d.rssi, eStop: d.eStop, fields: d.fields };
}

export function planView(p: Plan, opts: { outputLines?: number } = {}) {
  const n = opts.outputLines ?? 10;
  return {
    id: p.id,
    source: p.source,
    title: p.title,
    status: p.status,
    mode: p.mode,
    message: p.message,
    pause: p.pause,
    current: p.current,
    results: p.results,
    steps: p.steps.map((s) => ({
      index: s.index,
      description: s.description,
      gcode: s.gcode,
      verdict: s.verdict.verdict,
      reasons: s.verdict.reasons,
      status: s.status,
      output: s.output.slice(-n),
      captured: s.captured,
      error: s.error,
    })),
  };
}

function findLibraryFile(deps: ToolDeps, ref: { id?: string | undefined; name?: string | undefined }) {
  const files = deps.library.list();
  const f = ref.id ? files.find((x) => x.id === ref.id) : ref.name ? files.find((x) => x.name === ref.name) ?? files.find((x) => x.name.toLowerCase() === ref.name!.toLowerCase()) : undefined;
  if (!f) throw new Error(`No library file ${ref.id ?? ref.name ?? "(none given)"}`);
  return f;
}

interface EventRowRaw {
  id: number;
  ts: number;
  source: string;
  type: string;
  payload: string;
}

export function queryEvents(store: Store, f: { limit: number; type?: string | undefined; source?: string | undefined; sinceMs?: number | undefined; excludeCommands?: boolean }) {
  const where: string[] = [];
  const args: (string | number)[] = [];
  if (f.type) {
    where.push("type LIKE ?");
    args.push(`${f.type}%`);
  }
  if (f.source) {
    where.push("source = ?");
    args.push(f.source);
  }
  if (f.sinceMs !== undefined) {
    where.push("ts >= ?");
    args.push(f.sinceMs);
  }
  if (f.excludeCommands) where.push("type != 'command'");
  const sql = `SELECT * FROM events ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id DESC LIMIT ?`;
  const rows = store.db.prepare(sql).all(...args, f.limit) as EventRowRaw[];
  return rows.map((r) => ({ id: r.id, ts: r.ts, source: r.source, type: r.type, payload: JSON.parse(r.payload) as unknown }));
}

// ---------------------------------------------------------------------------
// Read tools
// ---------------------------------------------------------------------------

const fileRef = z
  .object({
    id: z.string().optional().describe("Library file id"),
    name: z.string().optional().describe("Library file name (used if id is not given)"),
  })
  .refine((v) => v.id !== undefined || v.name !== undefined, { message: "Give id or name" });

export const readTools: AnyTool[] = [
  defineTool({
    name: "get_status",
    description: "Current machine status: connection, state, machine and work positions, tool, spindle, feed, job progress, and any alarm with its meaning and recovery.",
    schema: z.object({}),
    run: async (deps) => statusView(deps),
  }),
  defineTool({
    name: "get_diagnose",
    description: "Latest diagnose report from the machine (switches, spindle, sensors, wifi RSSI, e-stop).",
    schema: z.object({}),
    run: async (deps) => diagnoseView(deps.machine.lastDiagnose) ?? { unavailable: "No diagnose report received yet" },
  }),
  defineTool({
    name: "get_offsets",
    description: "Work coordinate offsets (G54-G59), tool length offset and related parameters, read from the machine.",
    schema: z.object({}),
    run: async (deps) => {
      if (!deps.readOffsets) return { unavailable: "Offset reading is not available on this server yet" };
      return (await deps.readOffsets()) ?? { unavailable: "Could not read offsets (machine not connected?)" };
    },
  }),
  defineTool({
    name: "get_tool_state",
    description:
      "Active tool as the machine sees it (T9999 = 3D probe, T0 = wired probe), its length offset (TLO), TOOLMZ (setter reading of the last measured tool), REFMZ (reference tool's setter reading, which G10 with a Z word re-bases to the current tool) and which tool REFMZ is based on; plus probe registration and the last probe signal check (M492.3). Probing is blocked unless the probe is registered and its check has not failed (a real probe touch, a G38 contact or M491 on the setter, clears a failed check; Will can turn the block off in Settings → Safety).",
    schema: z.object({}),
    run: async (deps) => {
      if (!deps.machineState) return { unavailable: "Tool state is not wired on this server" };
      return { tool: deps.machineState.tool, probe: deps.machineState.probe };
    },
  }),
  defineTool({
    name: "explain_readout",
    description:
      "Explain a work-coordinate readout: work = machine − WCS offset − TLO (Z only), with the numbers filled in and the last recorded changes to each term (what changed, when, from what to what, and the command or plan step that caused it, or 'unexplained').",
    schema: z.object({ axis: z.enum(["x", "y", "z", "a"]).describe("Axis to explain") }),
    run: async (deps, input) => {
      if (!deps.machineState) return { unavailable: "Readout explanation is not wired on this server" };
      return deps.machineState.explainReadout(input.axis);
    },
  }),
  defineTool({
    name: "get_offset_changes",
    description:
      "Journal of changes to WCS offsets (e.g. G54.Z), G92, TLO, TOOLMZ and REFMZ, newest first, each with before/after values and its cause (command line, plan step, or 'unexplained'). Unexplained changes are the ones to worry about.",
    schema: z.object({
      limit: z.number().int().min(1).max(100).default(20),
      target: z.string().optional().describe("Only changes touching this value, e.g. 'G54.Z', 'TLO', 'REFMZ'"),
      sinceMinutes: z.number().positive().optional().describe("Only changes from the last N minutes"),
    }),
    run: async (deps, input) => {
      if (!deps.machineState) return { unavailable: "Offset change tracking is not wired on this server" };
      return {
        changes: deps.machineState.changes({
          limit: input.limit,
          ...(input.target !== undefined ? { targets: [input.target] } : {}),
          ...(input.sinceMinutes !== undefined ? { sinceMs: Date.now() - input.sinceMinutes * 60_000 } : {}),
        }),
      };
    },
  }),
  defineTool({
    name: "list_files",
    description: "G-code files: the server library (with stats) and, if requested, the machine SD card directory.",
    schema: z.object({
      sd: z.boolean().default(true).describe("Also list the machine SD card"),
      dir: z.string().default("/sd/gcodes").describe("SD directory to list"),
    }),
    run: async (deps, input) => {
      const library = deps.library.list().map((f) => ({ id: f.id, name: f.name, size: f.size, addedAt: f.addedAt, estimatedSec: f.stats?.estimatedSec, tools: f.stats?.tools }));
      let sd: unknown;
      if (input.sd) {
        if (!deps.listSdFiles) sd = { unavailable: "SD listing not wired" };
        else {
          try {
            sd = { dir: input.dir, entries: await deps.listSdFiles(input.dir) };
          } catch (e) {
            sd = { error: e instanceof Error ? e.message : String(e) };
          }
        }
      }
      return { library, sd };
    },
  }),
  defineTool({
    name: "read_machine",
    description:
      "Run one read-only command on the machine now and return its reply: diagnose (fresh sensor report), $# (offsets), $G (modal state), M114 (position), M119 (pin states), M498 (tool table), ls -s <dir>, version, model, config-get <key>. `md5sum <file>` and `cat <file>` are accepted but answer \"File not found\" for every file on this Z1 (seen on fw 1.0.12 and 1.1.4), so don't read that as the file being missing: `ls -s <dir>` lists the card. Nothing to approve: use this (not a plan) whenever you only need to read. Anything that is not a pure read is refused.",
    schema: z.object({ command: z.string().min(1).max(200).describe("e.g. 'diagnose', '$#', 'ls -s /sd/gcodes'") }),
    run: async (deps, input) => {
      const line = input.command.trim();
      if (!isReadOnlyCommand(line)) throw new Error(`"${line}" is not on the read-only list. To change anything on the machine, propose a plan.`);
      if (!deps.readCommand) return { unavailable: "Direct reads are not wired on this server" };
      const reply = await deps.readCommand(line);
      return { command: line, reply: reply.filter((l) => !/^ok$/i.test(l.trim())) };
    },
  }),
  defineTool({
    name: "read_sd_file",
    description:
      "Content of a file on the machine's SD card (e.g. /sd/gcodes/part.nc), as numbered lines, read with the firmware's cat (which can't open files on this Z1, fw 1.0.12 and 1.1.4: prefer the Part's or library's copy). Nothing to approve. Reads the first `lines` lines (default 400, max 3000); for the rest, use a Part or library copy (read_part_file / get_file) when the md5 matches. Not while a job runs.",
    schema: z.object({
      path: z.string().min(2).describe("Absolute SD path, e.g. /sd/gcodes/menorah-setup2-probe-v2.nc"),
      lines: z.number().int().min(1).max(3000).default(400),
    }),
    run: async (deps, input) => {
      if (!deps.readCommand) return { unavailable: "SD reads are not wired on this server" };
      const phase = deps.job?.().phase;
      if (phase === "uploading" || phase === "starting" || phase === "running" || phase === "paused" || phase === "toolchange") {
        throw new Error(`A job is ${phase}: SD file reads wait until it ends (use the Part or library copy meanwhile)`);
      }
      const path = input.path.startsWith("/") ? input.path : `/sd/gcodes/${input.path}`;
      const reply = await deps.readCommand(`cat ${escapePath(path)} ${input.lines}`);
      const text = reply.join("\n").replace(/\r/g, "");
      if (/^File not found:/m.test(text)) {
        const dir = path.slice(0, path.lastIndexOf("/")) || "/sd";
        let listing: unknown;
        try {
          listing = deps.listSdFiles ? (await deps.listSdFiles(dir)).map((e) => e.name) : undefined;
        } catch {
          listing = undefined;
        }
        const name = path.slice(path.lastIndexOf("/") + 1);
        const listed = Array.isArray(listing) && listing.includes(name);
        return {
          path,
          found: false,
          firmware: text.split("\n")[0],
          filesInDir: listing,
          ...(listed
            ? { note: "The file is on the card, but this firmware's cat can't open it (seen on the Z1, fw 1.0.12 and 1.1.4, for every file; md5sum fails the same way). Read the Part's or the library's copy instead (read_part_file / get_file). To check the card holds the same bytes, send that copy again (part_gcode_to_machine or sd_upload): `sent: false` means the card already had exactly those bytes." }
            : {}),
        };
      }
      const lines = text.split("\n");
      while (lines.length > 0 && /^(ok)?$/i.test(lines[lines.length - 1]!.trim())) lines.pop();
      return { path, found: true, lines: lines.map((l, i) => `${i + 1}: ${l}`), truncated: lines.length >= input.lines };
    },
  }),
  defineTool({
    name: "get_file",
    description: "Content of a library G-code file, as numbered lines. Long files are truncated; page with offset.",
    schema: z.object({
      id: z.string().optional().describe("Library file id"),
      name: z.string().optional().describe("Library file name (used if id is not given)"),
      offset: z.number().int().min(0).default(0).describe("First line (0-based)"),
      limit: z.number().int().min(1).max(2000).default(200).describe("Max lines to return"),
    }),
    run: async (deps, input) => {
      const f = findLibraryFile(deps, input);
      const lines = new TextDecoder().decode(deps.library.bytes(f.id)).split(/\r?\n/);
      const slice = lines.slice(input.offset, input.offset + input.limit);
      return { id: f.id, name: f.name, totalLines: lines.length, offset: input.offset, lines: slice, truncated: input.offset + slice.length < lines.length };
    },
  }),
  defineTool({
    name: "get_file_stats",
    description: "Stats for a library file from the G-code interpreter: work-coordinate bounds, estimated time, tools, WCS used, max spindle, warnings.",
    schema: fileRef,
    run: async (deps, input) => {
      const f = findLibraryFile(deps, input);
      return { id: f.id, name: f.name, size: f.size, stats: f.stats ?? { unavailable: "Analysis failed for this file" } };
    },
  }),
  defineTool({
    name: "get_probe_results",
    description: "Recent captured values from plan steps (probe contacts, positions, WCS offsets), newest first.",
    schema: z.object({ limit: z.number().int().min(1).max(100).default(10) }),
    run: async (deps, input) => ({ results: queryEvents(deps.store, { limit: input.limit, type: "capture" }).map((e) => ({ ts: e.ts, source: e.source, ...(e.payload as object) })) }),
  }),
  defineTool({
    name: "get_events",
    description: "Recent event log (commands sent, alarms, connection changes, plan lifecycle, captures), newest first. Filter by type prefix (e.g. 'plan.', 'alarm'), source (ui, copilot, mcp, machine, server) or time.",
    schema: z.object({
      limit: z.number().int().min(1).max(200).default(30),
      type: z.string().optional().describe("Type prefix filter"),
      source: z.string().optional(),
      sinceMinutes: z.number().positive().optional().describe("Only events from the last N minutes"),
    }),
    run: async (deps, input) => ({
      events: queryEvents(deps.store, { limit: input.limit, type: input.type, source: input.source, sinceMs: input.sinceMinutes !== undefined ? Date.now() - input.sinceMinutes * 60_000 : undefined }),
    }),
  }),
  defineTool({
    name: "get_plan",
    description: "A plan by id: steps with classifier verdicts and reasons, step status and machine output, captured results, pause reason.",
    schema: z.object({ id: z.string() }),
    run: async (deps, input) => {
      const p = deps.plans.get(input.id);
      if (!p) throw new Error(`No plan ${input.id}`);
      return planView(p);
    },
  }),
  defineTool({
    name: "list_plans",
    description: "Recent plans, newest first, with status and source.",
    schema: z.object({ limit: z.number().int().min(1).max(50).default(10) }),
    run: async (deps, input) => ({
      active: deps.plans.active?.id,
      plans: deps.plans.list(input.limit).map((p) => ({ id: p.id, title: p.title, source: p.source, status: p.status, createdAt: p.createdAt, message: p.message })),
    }),
  }),
];

export const readToolByName = new Map(readTools.map((t) => [t.name, t]));

/** Serialize a tool result for a model, capped so one tool cannot flood the context. */
export function resultText(v: unknown, max = 20_000): string {
  const s = JSON.stringify(v, (_k, val: unknown) => (val === undefined ? null : val));
  return s.length > max ? `${s.slice(0, max)}... [truncated ${s.length - max} chars]` : s;
}
