import Database from "better-sqlite3";
import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  isCutterType,
  isMaterialGroup,
  type CatalogCutter,
  type CatalogView,
  type CutterType,
  type CuttingData,
  type CuttingTool,
  type CuttingToolCreate,
  type CuttingToolPatch,
  type LaserSetting,
  MAKERA_LASER,
  type MaterialGroup,
} from "@spindlemate/protocol";

/**
 * Will's cutting-tool inventory (a table in our DB) and Makera's cutter catalog (Makera Studio's
 * makera_library.db on this machine, opened read-only and never copied: it is Makera's data, and
 * the repo is headed for open source). A tool picked from the catalog keeps its own copy of the
 * sizes, so the inventory still works when Studio is gone; only the cutting data needs Studio.
 */

export const DEFAULT_MAKERA_LIBRARY = join(homedir(), "Library", "Application Support", "MakeraStudio", "makera_library.db");

/** Bad input (HTTP 400). */
export class CuttingToolError extends Error {}

/** Makera Studio's material categories -> our groups. */
const CATEGORY_GROUP: Record<string, MaterialGroup> = {
  Wood: "wood",
  Plastic: "plastic",
  "Aluminum Alloys": "aluminum",
  "Copper Alloys": "copper",
  PCB: "pcb",
  Composites: "composite",
};

interface CatalogRow {
  cutterId: string;
  g_ID: string | null;
  cutterName: string;
  groupName: string | null;
  parentName: string | null;
  cutterDiameter: number | null;
  cutterMaxDiameter: number | null;
  cutterTipDiameter: number | null;
  cutterFluteLength: number | null;
  cutterCornerRadius: number | null;
  cutterAngle: number | null;
  metalDuty: number | null;
}

function typeOf(parent: string | null, group: string | null, name: string): CutterType {
  const g = `${parent ?? ""} ${group ?? ""} ${name}`.toLowerCase();
  if (g.includes("corn")) return "corn";
  if (g.includes("chamfer")) return "chamfer";
  if (g.includes("ball")) return "ball";
  if (g.includes("thread")) return "thread";
  if (g.includes("drill")) return "drill";
  if (g.includes("solder")) return "other";
  if (g.includes("engrav")) return "engraver";
  if (g.includes("flat")) return "flat";
  return "other";
}

const pos = (v: number | null | undefined): number | undefined => (v === null || v === undefined || !(v > 0) ? undefined : v);

/** Makera's catalog, read from Studio's library. Re-reads the file when it changes. */
export class MakeraCatalog {
  private cache: { mtimeMs: number; cutters: CatalogCutter[]; data: Map<string, CuttingData[]> } | undefined;

  constructor(readonly path: string) {}

  private load(): { cutters: CatalogCutter[]; data: Map<string, CuttingData[]> } | undefined {
    if (!existsSync(this.path)) return undefined;
    const mtimeMs = statSync(this.path).mtimeMs;
    if (this.cache && this.cache.mtimeMs === mtimeMs) return this.cache;
    const db = new Database(this.path, { readonly: true, fileMustExist: true });
    try {
      const rows = db
        .prepare(
          `SELECT c.cutterId, c.g_ID, c.cutterName, g.name AS groupName, p.name AS parentName, c.cutterDiameter, c.cutterMaxDiameter,
                  c.cutterTipDiameter, c.cutterFluteLength, c.cutterCornerRadius, c.cutterAngle, c.metalDuty
           FROM t_MakeraCutterList c
           LEFT JOIN t_MakeraCutterGroup g ON g.cutterGroupid = c.groupId
           LEFT JOIN t_MakeraCutterGroup p ON p.cutterGroupid = g.parentId`,
        )
        .all() as CatalogRow[];
      const props = db
        .prepare(
          `SELECT pr.cutterID AS cutterId, m.materialSubcategoryName AS material, mc.materialCategoryName AS category, pr.spindleSpeed AS rpm,
                  pr.feedRate AS feed, pr.plungeFeedRate AS plunge, pr.stepDown, pr.stepOver, pr.coolant
           FROM t_MakeraCutterProperties pr
           JOIN t_MaterialList m ON m.materialID = pr.materialId
           LEFT JOIN t_MaterialCategory mc ON mc.materialCategoryID = m.materialCategoryID`,
        )
        .all() as { cutterId: string; material: string; category: string | null; rpm: number; feed: number; plunge: number; stepDown: number; stepOver: number; coolant: number }[];
      const data = new Map<string, CuttingData[]>();
      for (const p of props) {
        const list = data.get(p.cutterId) ?? [];
        list.push({ material: p.material, group: p.category ? CATEGORY_GROUP[p.category] : undefined, rpm: p.rpm, feed: p.feed, plunge: p.plunge, stepDown: p.stepDown, stepOver: p.stepOver, coolant: p.coolant === 1 });
        data.set(p.cutterId, list);
      }
      const cutters = rows.map((r): CatalogCutter => {
        const type = typeOf(r.parentName, r.groupName, r.cutterName);
        const max = pos(r.cutterMaxDiameter);
        const tip = pos(r.cutterTipDiameter);
        // an engraving bit cuts with its tip; everything else with its full diameter
        const diameter = (type === "engraver" ? (tip ?? max) : (max ?? tip)) ?? pos(r.cutterDiameter) ?? 0;
        const groups = [...new Set((data.get(r.cutterId) ?? []).map((d) => d.group).filter((g): g is MaterialGroup => g !== undefined))];
        return {
          catalogId: r.cutterId,
          makeraId: r.g_ID || undefined,
          name: r.cutterName,
          group: [r.parentName, r.groupName].filter(Boolean).join(" · "),
          type,
          diameter,
          shank: pos(r.cutterDiameter),
          fluteLength: pos(r.cutterFluteLength),
          cornerRadius: pos(r.cutterCornerRadius),
          angle: pos(r.cutterAngle),
          metal: r.metalDuty === 1,
          materials: groups,
        };
      });
      cutters.sort((a, b) => a.type.localeCompare(b.type) || a.diameter - b.diameter || a.name.localeCompare(b.name));
      this.cache = { mtimeMs, cutters, data };
      return this.cache;
    } finally {
      db.close();
    }
  }

  /** Studio's cutters, after the ones this app offers itself (the laser), which are there without Studio too. */
  view(): CatalogView {
    try {
      const c = this.load();
      return c ? { available: true, source: this.path, cutters: [MAKERA_LASER, ...c.cutters] } : { available: false, source: `Makera Studio's library isn't at ${this.path}`, cutters: [MAKERA_LASER] };
    } catch (e) {
      return { available: false, source: `Couldn't read Makera Studio's library: ${(e as Error).message}`, cutters: [MAKERA_LASER] };
    }
  }

  cutter(catalogId: string): CatalogCutter | undefined {
    return this.view().cutters.find((c) => c.catalogId === catalogId);
  }

  cuttingData(catalogId: string): CuttingData[] {
    try {
      return this.load()?.data.get(catalogId) ?? [];
    } catch {
      return [];
    }
  }
}

interface Row {
  id: string;
  json: string;
}

export interface CuttingToolEvents {
  change: [CuttingTool[]];
}

export class CuttingTools extends EventEmitter<CuttingToolEvents> {
  constructor(
    private readonly db: Database.Database,
    readonly catalog: MakeraCatalog,
    private readonly log: (source: string, type: string, payload: unknown) => void = () => {},
  ) {
    super();
    db.exec("CREATE TABLE IF NOT EXISTS cutting_tools (id TEXT PRIMARY KEY, created INTEGER NOT NULL, json TEXT NOT NULL)");
  }

  list(): CuttingTool[] {
    const rows = this.db.prepare("SELECT id, json FROM cutting_tools ORDER BY created").all() as Row[];
    return rows.map((r) => JSON.parse(r.json) as CuttingTool);
  }

  get(id: string): CuttingTool | undefined {
    const r = this.db.prepare("SELECT id, json FROM cutting_tools WHERE id = ?").get(id) as Row | undefined;
    return r ? (JSON.parse(r.json) as CuttingTool) : undefined;
  }

  /** Add a catalog cutter (or add to its count when it's already listed) or a custom tool. */
  add(input: CuttingToolCreate, source: string): CuttingTool {
    const count = checkCount(input.count);
    const now = Date.now();
    let tool: CuttingTool;
    if ("catalogId" in input) {
      const c = this.catalog.cutter(input.catalogId);
      if (!c) throw new CuttingToolError(`No cutter ${input.catalogId} in Makera's catalog`);
      const have = this.list().find((t) => t.catalogId === c.catalogId);
      if (have) return this.update(have.id, { count: have.count + count }, source);
      tool = {
        id: randomUUID(),
        source: "makera",
        catalogId: c.catalogId,
        makeraId: c.makeraId,
        name: c.name,
        type: c.type,
        diameter: c.diameter,
        shank: c.shank,
        fluteLength: c.fluteLength,
        cornerRadius: c.cornerRadius,
        angle: c.angle,
        materials: c.materials,
        count,
        notes: undefined,
        ...(c.type === "laser" ? { laser: [] } : {}),
        createdAt: now,
        updatedAt: now,
      };
    } else {
      const name = checkName(input.name);
      if (!isCutterType(input.type)) throw new CuttingToolError(`Unknown cutter type ${String(input.type)}`);
      tool = {
        id: randomUUID(),
        source: "custom",
        catalogId: undefined,
        makeraId: undefined,
        name,
        type: input.type,
        // A laser has no cutting diameter (0 when not given).
        diameter: input.type === "laser" ? (checkSize("spot size", input.diameter, false, true) ?? 0) : checkSize("diameter", input.diameter, true)!,
        shank: checkSize("shank", input.shank),
        fluteLength: checkSize("flute length", input.fluteLength),
        cornerRadius: checkSize("corner radius", input.cornerRadius, false, true),
        angle: checkSize("angle", input.angle),
        materials: checkMaterials(input.materials),
        count,
        notes: checkNotes(input.notes),
        ...(input.type === "laser" ? { laser: [] } : {}),
        createdAt: now,
        updatedAt: now,
      };
    }
    this.db.prepare("INSERT INTO cutting_tools (id, created, json) VALUES (?, ?, ?)").run(tool.id, tool.createdAt, JSON.stringify(tool));
    this.log(source, "cutting_tool.added", { id: tool.id, name: tool.name, count: tool.count });
    this.changed();
    return tool;
  }

  update(id: string, patch: CuttingToolPatch, source: string): CuttingTool {
    const t = this.get(id);
    if (!t) throw new CuttingToolError(`No tool ${id}`);
    const next: CuttingTool = { ...t, updatedAt: Date.now() };
    if (patch.count !== undefined) next.count = checkCount(patch.count);
    if (patch.name !== undefined) next.name = checkName(patch.name);
    if (patch.materials !== undefined) next.materials = checkMaterials(patch.materials);
    if (patch.notes !== undefined) next.notes = checkNotes(patch.notes);
    if (patch.type !== undefined) {
      if (!isCutterType(patch.type)) throw new CuttingToolError(`Unknown cutter type ${String(patch.type)}`);
      next.type = patch.type;
    }
    if (patch.diameter !== undefined) next.diameter = checkSize("diameter", patch.diameter, true)!;
    if (patch.shank !== undefined) next.shank = checkSize("shank", patch.shank);
    if (patch.fluteLength !== undefined) next.fluteLength = checkSize("flute length", patch.fluteLength);
    if (patch.laser !== undefined) {
      if (next.type !== "laser") throw new CuttingToolError(`${next.name} isn't a laser`);
      next.laser = checkLaser(patch.laser);
    }
    this.db.prepare("UPDATE cutting_tools SET json = ? WHERE id = ?").run(JSON.stringify(next), id);
    this.log(source, "cutting_tool.updated", { id, name: next.name, ...(patch.count !== undefined ? { count: { before: t.count, after: next.count } } : {}), fields: Object.keys(patch) });
    this.changed();
    return next;
  }

  remove(id: string, source: string): void {
    const t = this.get(id);
    if (!t) throw new CuttingToolError(`No tool ${id}`);
    this.db.prepare("DELETE FROM cutting_tools WHERE id = ?").run(id);
    this.log(source, "cutting_tool.removed", { id, name: t.name, count: t.count });
    this.changed();
  }

  /** Makera's cutting data for a tool picked from the catalog (empty for custom tools). */
  cuttingData(tool: CuttingTool): CuttingData[] {
    return tool.catalogId ? this.catalog.cuttingData(tool.catalogId) : [];
  }

  /** One line for the copilot's context: "11 tools (2 out)". */
  summary(): string {
    const all = this.list();
    const out = all.filter((t) => t.count === 0).length;
    return all.length === 0 ? "none listed yet" : `${all.length} tools${out ? ` (${out} out)` : ""}`;
  }

  private changed(): void {
    this.emit("change", this.list());
  }
}

function checkCount(v: unknown): number {
  if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > 999) throw new CuttingToolError("count must be a whole number from 0 to 999");
  return v;
}

function checkName(v: unknown): string {
  if (typeof v !== "string" || !v.trim()) throw new CuttingToolError("name is required");
  return v.trim().slice(0, 120);
}

function checkNotes(v: unknown): string | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== "string") throw new CuttingToolError("notes must be text");
  return v.trim().slice(0, 500) || undefined;
}

function checkLaser(v: unknown): LaserSetting[] {
  if (!Array.isArray(v) || v.length > 100) throw new CuttingToolError("laser settings must be a list");
  return v.map((x: unknown, i): LaserSetting => {
    const o = (typeof x === "object" && x !== null ? x : {}) as Record<string, unknown>;
    const n = `laser setting ${i + 1}`;
    if (!isMaterialGroup(o["material"])) throw new CuttingToolError(`${n}: material must be one of aluminum, copper, plastic, wood, composite, pcb`);
    const power = o["power"];
    if (typeof power !== "number" || !(power > 0 && power <= 100)) throw new CuttingToolError(`${n}: power must be a percentage from 1 to 100`);
    const feed = o["feed"];
    if (typeof feed !== "number" || !(feed > 0 && feed <= 20000)) throw new CuttingToolError(`${n}: feed must be in mm/min`);
    const passes = o["passes"] ?? 1;
    if (typeof passes !== "number" || !Number.isInteger(passes) || passes < 1 || passes > 50) throw new CuttingToolError(`${n}: passes must be a whole number from 1 to 50`);
    const use = o["use"];
    if (use !== undefined && use !== null && typeof use !== "string") throw new CuttingToolError(`${n}: use must be text`);
    return { material: o["material"], use: typeof use === "string" ? use.trim().slice(0, 120) || undefined : undefined, power, feed, passes, notes: checkNotes(o["notes"] ?? undefined) };
  });
}

function checkMaterials(v: unknown): MaterialGroup[] {
  if (!Array.isArray(v) || !v.every(isMaterialGroup)) throw new CuttingToolError("materials must be a list of: aluminum, copper, plastic, wood, composite, pcb");
  return [...new Set(v)];
}

function checkSize(what: string, v: unknown, required = false, zeroOk = false): number | undefined {
  if (v === undefined || v === null) {
    if (required) throw new CuttingToolError(`${what} is required`);
    return undefined;
  }
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || (!zeroOk && v === 0) || v > 500) throw new CuttingToolError(`${what} must be a size in mm`);
  return v;
}
