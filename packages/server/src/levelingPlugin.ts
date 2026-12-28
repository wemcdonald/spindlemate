/**
 * HTTP, WS and agent wiring for auto-leveling (leveling.ts).
 *
 * HTTP: GET /api/leveling (state + last grid).
 * WS: `leveling` on connect and whenever compensation or the grid changes.
 * Copilot and MCP: `leveling_status` (read) and `leveling_prepare` (the plan lines; uploads the
 * library file to the SD card when missing). Moving the machine stays with plans.
 */
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { LevelingGrid, LevelingState, ServerMessage } from "@spindlemate/protocol";
import type { AppExtension } from "./app.js";
import type { CopilotTool } from "./copilot/copilot.js";
import type { ToolOutcome } from "./copilot/tools.js";
import type { LevelingService } from "./leveling.js";
import type { McpTool } from "./mcp/server.js";

export function registerLeveling(app: FastifyInstance, svc: LevelingService, broadcast: (m: ServerMessage) => void): AppExtension {
  svc.on("change", (state) => broadcast({ type: "leveling", state }));
  app.get("/api/leveling", async () => svc.state);
  return {
    onConnect(send) {
      send({ type: "leveling", state: svc.state });
    },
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

const r3 = (v: number | undefined) => (v === undefined ? undefined : Math.round(v * 1000) / 1000);

/** The grid for an agent: heights as rows (Y up), rounded, plus where and when. */
export function gridView(g: LevelingGrid | undefined): unknown {
  if (!g) return undefined;
  const rows: (number | null)[][] = [];
  if (g.xPoints && g.yPoints && g.startMachine && g.size) {
    const sx = g.size.width / (g.xPoints - 1), sy = g.size.depth / (g.yPoints - 1);
    for (let j = 0; j < g.yPoints; j++) {
      const row: (number | null)[] = [];
      for (let i = 0; i < g.xPoints; i++) {
        const px = g.startMachine.x + sx * i, py = g.startMachine.y + sy * j;
        const s = g.samples.find((p) => Math.abs(p.x - px) < 0.01 && Math.abs(p.y - py) < 0.01);
        row.push(s ? r3(s.z)! : null);
      }
      rows.push(row);
    }
  }
  return {
    status: g.status,
    startedAt: new Date(g.startedAt).toISOString(),
    finishedAt: g.finishedAt ? new Date(g.finishedAt).toISOString() : undefined,
    grid: g.xPoints && g.yPoints ? `${g.xPoints} x ${g.yPoints}` : undefined,
    probeHeight: g.height,
    area: g.area ? { ...g.area, wcs: g.wcs } : undefined,
    startMachine: g.startMachine,
    size: g.size,
    file: g.file,
    rangeMm: r3(g.range),
    maxFromFirstPointMm: r3(g.maxFromStart),
    heights: rows.length > 0 ? { note: "mm relative to the first point; rows go +Y from the first corner, columns +X", rows } : undefined,
    samples: rows.length === 0 ? g.samples.map((s) => [r3(s.x), r3(s.y), r3(s.z)]) : undefined,
    message: g.message,
  };
}

function statusView(st: LevelingState): unknown {
  return {
    compensationOn: st.active,
    gridRangeMm: r3(st.maxDelta),
    lastGrid: gridView(st.grid),
    note: st.active
      ? "Every move gets a Z offset from the grid until M370 or a reset. Before a job on other stock or another area, clear it (M370) or level again."
      : "Compensation is off.",
  };
}

const areaSchema = z.object({ x: z.number(), y: z.number(), width: z.number(), depth: z.number() }).describe("Work-coordinate rectangle: first corner x,y and size, mm");
const prepareSchema = z.object({
  file: z.string().optional().describe("Library file id or name, or its SD path (/sd/gcodes/<name>). Its cutting moves give the area; it is uploaded to the SD card if missing."),
  area: areaSchema.optional().describe("Level this work area instead of the file's extent (needed for a file that isn't in the library, or to level without a file)"),
  xPoints: z.number().int().min(2).max(15).optional().describe("Grid points along X (default 5)"),
  yPoints: z.number().int().min(2).max(15).optional().describe("Grid points along Y (default 5)"),
  height: z.number().min(0.1).max(20).optional().describe("mm above the surface the probe travels between points (default 5): clear the clamps' and stock's bumps"),
  inset: z.number().min(0).max(50).optional().describe("Shrink the file's extent on every side, mm (default 0), e.g. to stay off a chamfered edge"),
  zeroZ: z.boolean().optional().describe("Also probe Z at the grid's first corner and set the active work origin's Z zero there (default false)"),
  play: z.boolean().optional().describe("Level, then play the file in the same step (default when a file is given). false: level only, now."),
});

const DESC = {
  status:
    "Auto-leveling: whether the firmware's Z compensation is on (and its grid's range), and the last grid probed: heights relative to the first point, range, area, file. Nothing to approve.",
  prepare:
    "Prepare auto-leveling the way Makera Studio does it (the firmware's M495 probes an I x J grid with the probe, then compensates Z for every move). " +
    "Returns `lines` for ONE propose_plan step, and `notes` to act on: with a file, `buffer M495 …` + `play` (the firmware levels just before the file's first line); with play:false, a bare M495 to level now. " +
    "Uploads the library file to the SD card if it isn't there (MD5 check). Moves nothing itself. " +
    "Before proposing: Z zero must be set at the grid's first corner (or zeroZ), the machine homed, and the file must change tool (M6) before it cuts. " +
    "Use for shallow cuts on uneven stock (PCB, engraving, cuts under 0.5 mm).",
};

function tools<T>(make: <S extends z.ZodObject>(name: string, description: string, schema: S, fn: (i: z.output<S>) => unknown) => T, svc: LevelingService): T[] {
  return [
    make("leveling_status", DESC.status, z.object({}), async () => ({ ...(statusView(svc.state) as object), machineLimits: await svc.limits() })),
    make("leveling_prepare", DESC.prepare, prepareSchema, (i) => svc.prepare(i)),
  ];
}

export function copilotLevelingTools(svc: LevelingService): CopilotTool[] {
  return tools((name, description, schema, fn): CopilotTool => ({ name, description, schema, call: (input) => run(() => fn(parse(schema, input))) }), svc);
}

export function mcpLevelingTools(svc: LevelingService): McpTool[] {
  return tools((name, description, schema, fn): McpTool => ({ name, description, schema, call: (input) => run(() => fn(parse(schema, input))) }), svc);
}
