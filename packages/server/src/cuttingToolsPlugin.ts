/**
 * HTTP, WS and copilot wiring for the cutting-tool inventory.
 *
 * HTTP: GET /api/cutting-tools, POST /api/cutting-tools (a catalog cutter or a custom tool),
 * PATCH/DELETE /api/cutting-tools/:id, GET /api/cutting-tools/catalog, and
 * GET /api/cutting-tools/catalog/:catalogId/data (Makera's cutting data per material).
 * WS: `cuttingTools` (the whole list) on connect and after every change.
 * Copilot: list/search/cutting data, plus add and count changes (it can't delete a tool).
 */
import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import { CUTTER_TYPES, MATERIAL_GROUPS, isMaterialGroup, type CatalogCutter, type CuttingData, type CuttingTool, type CuttingToolCreate, type CuttingToolPatch, type MaterialGroup, type ServerMessage } from "@spindlemate/protocol";
import type { AppExtension } from "./app.js";
import type { CopilotTool } from "./copilot/copilot.js";
import type { ToolOutcome } from "./copilot/tools.js";
import { CuttingToolError, type CuttingTools } from "./cuttingTools.js";
import type { McpTool } from "./mcp/server.js";

export function registerCuttingTools(app: FastifyInstance, tools: CuttingTools, broadcast: (m: ServerMessage) => void): AppExtension {
  tools.on("change", (list) => broadcast({ type: "cuttingTools", tools: list }));
  const fail = (reply: FastifyReply, e: unknown) => reply.code(e instanceof CuttingToolError ? 400 : 500).send({ error: (e as Error).message });

  app.get("/api/cutting-tools", async () => tools.list());
  app.get("/api/cutting-tools/catalog", async () => tools.catalog.view());
  app.get<{ Params: { catalogId: string } }>("/api/cutting-tools/catalog/:catalogId/data", async (req) => tools.catalog.cuttingData(req.params.catalogId));
  app.post<{ Body: CuttingToolCreate }>("/api/cutting-tools", async (req, reply) => {
    try {
      return reply.send(tools.add(req.body ?? ({} as CuttingToolCreate), "ui"));
    } catch (e) {
      return fail(reply, e);
    }
  });
  app.patch<{ Params: { id: string }; Body: CuttingToolPatch }>("/api/cutting-tools/:id", async (req, reply) => {
    try {
      return reply.send(tools.update(req.params.id, req.body ?? {}, "ui"));
    } catch (e) {
      return fail(reply, e);
    }
  });
  app.delete<{ Params: { id: string } }>("/api/cutting-tools/:id", async (req, reply) => {
    try {
      tools.remove(req.params.id, "ui");
      return reply.send({ ok: true });
    } catch (e) {
      return fail(reply, e);
    }
  });

  return {
    onConnect(send) {
      send({ type: "cuttingTools", tools: tools.list() });
    },
    async handle() {
      return false;
    },
  };
}

// ---------------------------------------------------------------------------
// Copilot and MCP tools
// ---------------------------------------------------------------------------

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

const TYPES = CUTTER_TYPES.map((t) => t.type) as [string, ...string[]];
const GROUPS = MATERIAL_GROUPS.map((g) => g.group) as [MaterialGroup, ...MaterialGroup[]];

/** "6061", "Delrin", "aluminum" -> the material group and Makera's material name, when known. */
function resolveMaterial(tools: CuttingTools, material: string | undefined): { group: MaterialGroup | undefined; name: string | undefined } {
  if (!material) return { group: undefined, name: undefined };
  const m = material.trim().toLowerCase();
  if (isMaterialGroup(m)) return { group: m, name: undefined };
  if (m === "aluminium" || m === "alu") return { group: "aluminum", name: undefined };
  if (m === "brass" || m === "copper") return { group: "copper", name: undefined };
  for (const c of tools.catalog.view().cutters.slice(0, 200)) {
    const d = tools.catalog.cuttingData(c.catalogId).find((x) => x.material.toLowerCase().includes(m));
    if (d) return { group: d.group, name: d.material };
  }
  throw new Error(`Unknown material "${material}": use a group (${GROUPS.join(", ")}) or a Makera material name (6061 Aluminum, Delrin, Acrylic, Hardwood…)`);
}

function dataFor(list: CuttingData[], name: string | undefined, group: MaterialGroup | undefined): CuttingData[] {
  if (name) return list.filter((d) => d.material === name);
  if (group) return list.filter((d) => d.group === group);
  return list;
}

const listSchema = z.object({
  material: z.string().optional().describe("A material group (aluminum, copper, plastic, wood, composite, pcb) or a Makera material name (6061 Aluminum, Delrin…): only tools for it, with Makera's cutting data for it"),
  type: z.enum(TYPES).optional(),
  minDiameter: z.number().optional(),
  maxDiameter: z.number().optional(),
  inStockOnly: z.boolean().default(true).describe("Leave out tools with a count of 0 (default true)"),
});

function listView(tools: CuttingTools, i: z.output<typeof listSchema>) {
  const mat = resolveMaterial(tools, i.material);
  const all = tools.list();
  const rows = all
    .filter((t) => (!i.inStockOnly || t.count > 0) && (!i.type || t.type === i.type) && (i.minDiameter === undefined || t.diameter >= i.minDiameter) && (i.maxDiameter === undefined || t.diameter <= i.maxDiameter) && (!mat.group || t.materials.includes(mat.group)))
    .map((t) => ({ ...toolView(t), ...(mat.group || mat.name ? { cuttingData: dataFor(tools.cuttingData(t), mat.name, mat.group) } : {}) }));
  return { tools: rows, listed: all.length, out: all.filter((t) => t.count === 0).map((t) => t.name), material: mat };
}

function toolView(t: CuttingTool) {
  return { id: t.id, name: t.name, type: t.type, diameter: t.diameter, shank: t.shank, fluteLength: t.fluteLength, cornerRadius: t.cornerRadius, angle: t.angle, materials: t.materials, count: t.count, source: t.source, notes: t.notes, ...(t.type === "laser" ? { laserSettings: t.laser ?? [] } : {}) };
}

function catalogView(c: CatalogCutter) {
  return { catalogId: c.catalogId, name: c.name, group: c.group, type: c.type, diameter: c.diameter, shank: c.shank, fluteLength: c.fluteLength, metal: c.metal, materials: c.materials };
}

const catalogSchema = z.object({ q: z.string().optional().describe("Words in the cutter's name or group, e.g. \"2mm flat\", \"ball metal\""), type: z.enum(TYPES).optional(), metal: z.boolean().optional(), limit: z.number().int().min(1).max(60).default(20) });

function catalogSearch(tools: CuttingTools, i: z.output<typeof catalogSchema>) {
  const v = tools.catalog.view();
  if (!v.available) throw new Error(v.source);
  const words = (i.q ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  const owned = new Map(tools.list().map((t) => [t.catalogId, t.count]));
  const hits = v.cutters.filter((c) => (!i.type || c.type === i.type) && (i.metal === undefined || c.metal === i.metal) && words.every((w) => `${c.name} ${c.group}`.toLowerCase().includes(w)));
  return { cutters: hits.slice(0, i.limit).map((c) => ({ ...catalogView(c), have: owned.get(c.catalogId) ?? 0 })), total: hits.length };
}

const dataSchema = z.object({ toolId: z.string().optional(), catalogId: z.string().optional(), material: z.string().optional().describe("Group or Makera material name; omit for every material") });

function cuttingDataView(tools: CuttingTools, i: z.output<typeof dataSchema>) {
  const tool = i.toolId ? tools.get(i.toolId) : undefined;
  if (i.toolId && !tool) throw new Error(`No tool ${i.toolId}`);
  const catalogId = tool?.catalogId ?? i.catalogId;
  if (!catalogId) throw new Error(tool ? `${tool.name} is a custom tool: Makera has no cutting data for it` : "Give toolId or catalogId");
  const mat = resolveMaterial(tools, i.material);
  return { cutter: tools.catalog.cutter(catalogId)?.name ?? tool?.name, units: "rpm, mm/min, mm", data: dataFor(tools.catalog.cuttingData(catalogId), mat.name, mat.group) };
}

const addSchema = z.object({
  catalogId: z.string().optional().describe("A cutter from cutting_catalog_search; adds to its count when already listed"),
  name: z.string().optional(),
  type: z.enum(TYPES).optional(),
  diameter: z.number().optional(),
  shank: z.number().optional(),
  fluteLength: z.number().optional(),
  materials: z.array(z.enum(GROUPS)).optional(),
  count: z.number().int().min(0).max(999).default(1),
  notes: z.string().optional(),
});

function addTool(tools: CuttingTools, i: z.output<typeof addSchema>, source: string) {
  if (i.catalogId) return toolView(tools.add({ catalogId: i.catalogId, count: i.count }, source));
  if (!i.name || !i.type || i.diameter === undefined) throw new Error("A custom tool needs name, type and diameter (or give catalogId)");
  return toolView(tools.add({ name: i.name, type: i.type as CuttingTool["type"], diameter: i.diameter, shank: i.shank, fluteLength: i.fluteLength, materials: i.materials ?? [], count: i.count, notes: i.notes }, source));
}

const laserSettingSchema = z.object({
  material: z.enum(GROUPS),
  use: z.string().optional().describe('What it was for, e.g. "silkscreen on FR4"'),
  power: z.number().min(1).max(100).describe("Percent of full power (M3 S0.3 = 30)"),
  feed: z.number().positive().describe("mm/min"),
  passes: z.number().int().min(1).max(50).default(1),
  notes: z.string().optional(),
});

const updateSchema = z.object({
  toolId: z.string(),
  count: z.number().int().min(0).max(999).optional(),
  notes: z.string().optional(),
  laserSettings: z.array(laserSettingSchema).optional().describe("Laser tools only: the whole list of settings that worked (send the existing ones too, they are replaced)"),
});

const DESC = {
  list: "Will's cutting tools (end mills, drills, bits, and the laser with the settings that worked per material) with how many he has, sizes (mm) and the materials each is for. Plan with these: suggest only tools he has. Give `material` to get only tools for it, each with Makera's cutting data (rpm, feed, plunge, step-down, step-over) as a starting point.",
  catalog: "Search Makera's cutter catalog (from Makera Studio on the server's Mac), e.g. to name a cutter Will could buy, or before cutting_tool_add. `have` is how many he owns.",
  data: "Makera's cutting data for one of Will's tools (toolId) or a catalog cutter (catalogId), per material: rpm, feed, plunge (mm/min), step-down and step-over (mm). Custom tools have none.",
  add: "Add a tool to Will's inventory: a catalog cutter (catalogId, count; adds to the count when already listed) or a custom tool (name, type, diameter, materials, count). Only when Will tells you he has it.",
  update: "Change how many of a tool Will has (e.g. he broke one: count − 1), its notes, or a laser's settings (laserSettings: power %, feed, passes per material, for what worked). Only when Will tells you, or a laser test he judged good. You can't delete tools; Will can in Settings → Cutting tools.",
};

export function copilotCuttingTools(tools: CuttingTools): CopilotTool[] {
  const tool = <S extends z.ZodType>(name: string, description: string, schema: S, fn: (i: z.output<S>) => unknown): CopilotTool => ({ name, description, schema, call: (input) => run(() => fn(parse(schema, input))) });
  return [
    tool("cutting_tools_list", DESC.list, listSchema, (i) => listView(tools, i)),
    tool("cutting_catalog_search", DESC.catalog, catalogSchema, (i) => catalogSearch(tools, i)),
    tool("cutting_data", DESC.data, dataSchema, (i) => cuttingDataView(tools, i)),
    tool("cutting_tool_add", DESC.add, addSchema, (i) => addTool(tools, i, "copilot")),
    tool("cutting_tool_update", DESC.update, updateSchema, (i) =>
      toolView(tools.update(i.toolId, { count: i.count, notes: i.notes, laser: i.laserSettings?.map((l) => ({ material: l.material, use: l.use, power: l.power, feed: l.feed, passes: l.passes, notes: l.notes })) }, "copilot")),
    ),
  ];
}

/** MCP clients read the inventory; changing it stays in the UI and the copilot. */
export function mcpCuttingTools(tools: CuttingTools): McpTool[] {
  const tool = <S extends z.ZodObject>(name: string, description: string, schema: S, fn: (i: z.output<S>) => unknown): McpTool => ({ name, description, schema, call: (input) => run(() => fn(parse(schema, input))) });
  return [tool("cutting_tools_list", DESC.list, listSchema, (i) => listView(tools, i)), tool("cutting_catalog_search", DESC.catalog, catalogSchema, (i) => catalogSearch(tools, i)), tool("cutting_data", DESC.data, dataSchema, (i) => cuttingDataView(tools, i))];
}
