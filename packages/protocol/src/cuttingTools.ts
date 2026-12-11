/**
 * Will's cutting-tool inventory: the end mills, drills and bits he owns, how many, and what
 * materials each is for. The copilot plans with it; files and Part steps whose G-code header
 * names a tool are checked against it ("have 3" / "none in your tools").
 *
 * Makera cutters come from Makera Studio's catalog (makera_library.db on the server's machine,
 * read in place, never copied into the repo). Studio's G-code headers name a cutter by its SKU
 * (`;@MKR|TOOL|number=1|id=112131605017|name=6*17mm Flat End(Metal)|…|diameter=6|…`), which is
 * the catalog's `g_ID`, so those match exactly; other headers match by type and diameter.
 */

export type CutterType = "flat" | "ball" | "bull" | "chamfer" | "engraver" | "drill" | "thread" | "corn" | "laser" | "other";

export const CUTTER_TYPES: readonly { type: CutterType; label: string }[] = [
  { type: "flat", label: "Flat end" },
  { type: "ball", label: "Ball nose" },
  { type: "bull", label: "Bull nose" },
  { type: "engraver", label: "Engraving" },
  { type: "chamfer", label: "Chamfer" },
  { type: "drill", label: "Drill" },
  { type: "thread", label: "Thread mill" },
  { type: "corn", label: "Corn" },
  { type: "laser", label: "Laser" },
  { type: "other", label: "Other" },
];

export function cutterTypeLabel(t: CutterType): string {
  return CUTTER_TYPES.find((x) => x.type === t)?.label ?? t;
}

/** Material groups, as Makera Studio groups its materials. */
export type MaterialGroup = "aluminum" | "copper" | "plastic" | "wood" | "composite" | "pcb";

export const MATERIAL_GROUPS: readonly { group: MaterialGroup; label: string; metal: boolean }[] = [
  { group: "aluminum", label: "Aluminum", metal: true },
  { group: "copper", label: "Brass, copper", metal: true },
  { group: "plastic", label: "Plastic", metal: false },
  { group: "wood", label: "Wood", metal: false },
  { group: "composite", label: "Composite", metal: false },
  { group: "pcb", label: "PCB", metal: false },
];

export function materialLabel(g: MaterialGroup): string {
  return MATERIAL_GROUPS.find((x) => x.group === g)?.label ?? g;
}

export function isMaterialGroup(v: unknown): v is MaterialGroup {
  return typeof v === "string" && MATERIAL_GROUPS.some((x) => x.group === v);
}

export function isCutterType(v: unknown): v is CutterType {
  return typeof v === "string" && CUTTER_TYPES.some((x) => x.type === v);
}

/** One tool Will owns (a row in the inventory). Sizes in mm. */
export interface CuttingTool {
  id: string;
  /** "makera": picked from Makera's catalog (catalogId/makeraId set); "custom": typed in. */
  source: "makera" | "custom";
  /** Makera Studio's cutterId, for its cutting data. */
  catalogId: string | undefined;
  /** Makera's SKU (the catalog's g_ID), as Studio's G-code headers write it in `id=`. */
  makeraId: string | undefined;
  name: string;
  type: CutterType;
  /** Cutting diameter. */
  diameter: number;
  shank: number | undefined;
  fluteLength: number | undefined;
  cornerRadius: number | undefined;
  /** Included angle (chamfer, engraving). */
  angle: number | undefined;
  materials: MaterialGroup[];
  count: number;
  notes: string | undefined;
  /** A laser's settings that worked, per material (laser tools only; absent on other tools). */
  laser?: LaserSetting[] | undefined;
  createdAt: number;
  updatedAt: number;
}

/** Laser power and speed that worked on one material, as Will records them. */
export interface LaserSetting {
  material: MaterialGroup;
  /** What it was for: "silkscreen on FR4", "cut 3 mm plywood". */
  use: string | undefined;
  /** Percent of full power, 1-100 (the Z1's `M3 S` is this / 100). */
  power: number;
  /** mm/min. */
  feed: number;
  passes: number;
  notes: string | undefined;
}

/** The laser's tool number on the Z1 (`M321` selects it). */
export const LASER_TOOL_NUMBER = 8888;

/**
 * The Z1's laser module, offered in the catalog picker by this app: Makera Studio's cutter library
 * has no laser. No size or cutting data; settings are recorded per material once it's added.
 */
export const MAKERA_LASER: CatalogCutter = {
  catalogId: "builtin:makera-laser",
  makeraId: undefined,
  name: "Makera laser module (T8888)",
  group: "Laser module",
  type: "laser",
  diameter: 0,
  shank: undefined,
  fluteLength: undefined,
  cornerRadius: undefined,
  angle: undefined,
  metal: false,
  materials: [],
  builtIn: true,
};

/** "30 % · 1000 mm/min · 2 passes" */
export function laserSettingText(l: Pick<LaserSetting, "power" | "feed" | "passes">): string {
  return `${fmtMm(l.power)} % · ${fmtMm(l.feed)} mm/min${l.passes > 1 ? ` · ${l.passes} passes` : ""}`;
}

/** POST /api/cutting-tools: a catalog cutter (catalogId + count) or a custom tool. */
export type CuttingToolCreate =
  | { catalogId: string; count: number }
  | {
      name: string;
      type: CutterType;
      diameter: number;
      shank?: number | undefined;
      fluteLength?: number | undefined;
      cornerRadius?: number | undefined;
      angle?: number | undefined;
      materials: MaterialGroup[];
      count: number;
      notes?: string | undefined;
    };

/** PATCH /api/cutting-tools/:id */
export interface CuttingToolPatch {
  count?: number | undefined;
  name?: string | undefined;
  materials?: MaterialGroup[] | undefined;
  notes?: string | undefined;
  diameter?: number | undefined;
  type?: CutterType | undefined;
  shank?: number | undefined;
  fluteLength?: number | undefined;
  /** A laser tool's settings, replacing the whole list. */
  laser?: LaserSetting[] | undefined;
}

/** A cutter in Makera's catalog. */
export interface CatalogCutter {
  catalogId: string;
  makeraId: string | undefined;
  name: string;
  /** Makera's group, e.g. "Flat End · Single Flute Metal". */
  group: string;
  type: CutterType;
  diameter: number;
  shank: number | undefined;
  fluteLength: number | undefined;
  cornerRadius: number | undefined;
  angle: number | undefined;
  /** Makera rates it for metal. */
  metal: boolean;
  /** The groups Makera gives cutting data for. */
  materials: MaterialGroup[];
  /** Offered by this app, not read from Makera Studio (MAKERA_LASER). */
  builtIn?: true | undefined;
}

/** Makera's starting numbers for one cutter in one material (mm/min, mm, rpm). */
export interface CuttingData {
  material: string;
  group: MaterialGroup | undefined;
  rpm: number;
  feed: number;
  plunge: number;
  stepDown: number;
  stepOver: number;
  coolant: boolean;
}

/** GET /api/cutting-tools/catalog */
export interface CatalogView {
  /** Where Studio's library was read from, or why it couldn't be. */
  available: boolean;
  source: string;
  cutters: CatalogCutter[];
}

// ---------------------------------------------------------------------------
// Tools named in a G-code file's header
// ---------------------------------------------------------------------------

/** A tool a G-code file's header names. */
export interface GcodeTool {
  number: number;
  diameter: number | undefined;
  type: CutterType | undefined;
  name: string | undefined;
  makeraId: string | undefined;
  cornerRadius: number | undefined;
}

const TYPE_WORDS: [RegExp, CutterType][] = [
  [/\bball/i, "ball"],
  [/\bbull/i, "bull"],
  [/\bchamfer/i, "chamfer"],
  [/\bthread/i, "thread"],
  [/\bdrill/i, "drill"],
  [/\bcorn\b/i, "corn"],
  [/\bv-?bit|\bengrav/i, "engraver"],
  [/\bflat\b|\bend\s*mill|\bendmill|\bsquare\b/i, "flat"],
];

/** "6mm flat 3FL", "Ball Nose", "Flat End" -> the cutter type, or undefined. */
export function cutterTypeOf(text: string): CutterType | undefined {
  return TYPE_WORDS.find(([re]) => re.test(text))?.[1];
}

const num = (s: string | undefined): number | undefined => {
  if (s === undefined || s.trim() === "") return undefined;
  const v = Number(s);
  return Number.isFinite(v) ? v : undefined;
};

/** The comment text of a line: `; …` or `( … )`, else undefined. */
function commentOf(line: string): string | undefined {
  const t = line.trim();
  if (t.startsWith(";")) return t.slice(1).trim();
  const m = /^\((.*)\)\s*$/.exec(t);
  return m ? m[1]!.trim() : undefined;
}

/**
 * The tools a file's header names, from the first 400 lines. Understands Makera Studio
 * (`;@MKR|TOOL|number=…|id=…|name=…|type=…|diameter=…`), Fusion (`(T1 D=6. CR=0. - flat end mill)`)
 * and hand-written (`; T1 D6 CR0 6mm flat 3FL`, `; T2-D5 R2.5 Ball …`) lines. The first line per
 * tool number wins.
 */
export function parseGcodeTools(text: string): GcodeTool[] {
  const out: GcodeTool[] = [];
  const add = (t: GcodeTool) => {
    if (!out.some((x) => x.number === t.number)) out.push(t);
  };
  const lines = text.split(/\r?\n/, 400);
  for (const raw of lines) {
    const c = commentOf(raw);
    if (!c) continue;
    const mkr = /^@MKR\|TOOL\|(.*)$/i.exec(c);
    if (mkr) {
      const f: Record<string, string> = {};
      for (const part of mkr[1]!.split("|")) {
        const kv = /^([A-Za-z_]+)\s*=\s*(.*)$/.exec(part.trim());
        if (kv) f[kv[1]!.toLowerCase()] = kv[2]!.trim();
      }
      const n = num(f["number"]);
      if (n === undefined || !Number.isInteger(n)) continue;
      const name = f["name"] || undefined;
      add({
        number: n,
        diameter: num(f["diameter"]) ?? num(f["tipdiameter"]),
        type: cutterTypeOf(`${f["type"] ?? ""} ${name ?? ""}`),
        name,
        makeraId: f["id"] || undefined,
        cornerRadius: num(f["cornerradius"]),
      });
      continue;
    }
    // "T1 D=6. CR=0. - flat end mill", "T1 D6 CR0 6mm flat", "T2-D5 R2.5 Ball 6sh"
    const m = /^T(\d+)\s*[-\s]\s*D\s*=?\s*([\d.]+)(.*)$/i.exec(c);
    if (m) {
      const rest = m[3] ?? "";
      const cr = /\b(?:CR|R)\s*=?\s*([\d.]+)/i.exec(rest);
      add({ number: Number(m[1]), diameter: num(m[2]), type: cutterTypeOf(rest), name: c, makeraId: undefined, cornerRadius: cr ? num(cr[1]) : undefined });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Checking a file's tools against the inventory
// ---------------------------------------------------------------------------

/** Diameters within this many mm are the same size. */
export const DIAMETER_TOLERANCE = 0.05;

/** Inventory tools that can stand in for a file's tool (owned or not, count may be 0). */
export function matchingTools(t: GcodeTool, inventory: readonly CuttingTool[]): CuttingTool[] {
  if (t.makeraId) {
    const exact = inventory.filter((x) => x.makeraId === t.makeraId);
    if (exact.length) return exact;
  }
  if (t.diameter === undefined) return [];
  return inventory.filter((x) => Math.abs(x.diameter - t.diameter!) <= DIAMETER_TOLERANCE && (t.type === undefined || x.type === t.type));
}

export interface ToolStock {
  tool: GcodeTool;
  matches: CuttingTool[];
  /** How many matching tools Will has (sum of counts). */
  have: number;
}

export function toolStock(tools: readonly GcodeTool[], inventory: readonly CuttingTool[]): ToolStock[] {
  return tools.map((tool) => {
    const matches = matchingTools(tool, inventory);
    return { tool, matches, have: matches.reduce((n, m) => n + m.count, 0) };
  });
}

/** "T2 Ø6 ball nose" */
export function gcodeToolLabel(t: GcodeTool): string {
  const parts = [`T${t.number}`];
  if (t.diameter !== undefined) parts.push(`Ø${fmtMm(t.diameter)}`);
  if (t.type) parts.push(cutterTypeLabel(t.type).toLowerCase());
  return parts.join(" ");
}

/** 3.175 -> "3.175", 6.0 -> "6" */
export function fmtMm(v: number): string {
  return String(Math.round(v * 1000) / 1000);
}

/** The tools of a file that Will has none of (count 0 or not listed). */
export function missingTools(stock: readonly ToolStock[]): ToolStock[] {
  return stock.filter((s) => s.have === 0 && (s.tool.diameter !== undefined || s.tool.makeraId !== undefined));
}
