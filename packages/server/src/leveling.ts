/**
 * Auto-leveling, the way Makera Studio does it (see @spindlemate/protocol leveling.ts): the firmware's M495
 * probes the grid and compensates Z. This service
 * - watches the firmware's replies and keeps the last grid (heights, size, range), persisted;
 * - tracks whether compensation is on (status `|O:`);
 * - prepares the plan lines for leveling a library file (its toolpath extent, its work origin,
 *   the file on the SD card) or an area, with the firmware's limits read from config.txt.
 *
 * It never moves the machine. The lines it prepares go through a plan and the safety checker.
 */
import { EventEmitter } from "node:events";
import { run } from "@spindlemate/gcode";
import {
  applyLevelingLine,
  checkLevelingSpec,
  configNumber,
  emptyGrid,
  escapePath,
  FIRMWARE_DEFAULT_GRID_SIZE,
  LEVELING_DEFAULTS,
  levelingCommand,
  levelingMaxDelta,
  parseConfigGet,
  parseLevelingCommand,
  parseLevelingLine,
  type LevelingArea,
  type LevelingGrid,
  type LevelingState,
  type LibraryFile,
  type MachineStatus,
} from "@spindlemate/protocol";
import { SD_GCODE_DIR } from "./jobs.js";

const GRID_KEY = "leveling.grid";
/** A sent M495 names the grid that starts within this long. */
const ARM_MS = 30 * 60_000;

export interface LevelingDeps {
  driver: {
    on(e: "text", fn: (line: string) => void): unknown;
    on(e: "sent", fn: (line: string, source: string) => void): unknown;
    on(e: "status", fn: (st: MachineStatus) => void): unknown;
    readonly lastStatus: MachineStatus | undefined;
    command(line: string, source: "server"): Promise<string[]>;
    upload(path: string, bytes: Uint8Array): Promise<{ skipped: boolean }>;
  };
  store: { getState<T>(k: string): T | undefined; setState(k: string, v: unknown): void; log(source: string, type: string, payload: unknown): void };
  library: { list(): LibraryFile[]; get(id: string): LibraryFile | undefined; bytes(id: string): Uint8Array };
  /** A job is uploading or running (no SD reads, uploads or config reads then). */
  jobActive: () => boolean;
  now?: () => number;
}

export interface LevelingLimits {
  /** `leveling-strategy.rectangular-grid.enable`; undefined when config.txt doesn't say. */
  enabled: boolean | undefined;
  /** Most points the firmware's grid holds (its configured size). */
  maxPoints: number;
  /** Compensation fades out above this Z (machine), if configured: `height_limit`. */
  heightLimit: number | undefined;
  /** Read from the machine, or the firmware defaults when it couldn't be read. */
  source: "machine" | "defaults";
}

export interface LevelingPrepareInput {
  /** A library file (id or name) or its SD path (/sd/gcodes/<name>, matched to the library by name). */
  file?: string | undefined;
  /** The work area to level. Default: the file's toolpath extent (cutting moves), shrunk by `inset`. */
  area?: LevelingArea | undefined;
  xPoints?: number | undefined;
  yPoints?: number | undefined;
  height?: number | undefined;
  /** Shrink the file's extent on every side, mm (default 0). Ignored with `area`. */
  inset?: number | undefined;
  /** Also probe Z at the first corner and set the active work origin's Z zero there. Default false. */
  zeroZ?: boolean | undefined;
  /** Level, then play the file (default when a file is given). false: level only. */
  play?: boolean | undefined;
}

export interface LevelingPrepared {
  /** One plan step's gcode, in order. */
  lines: string[];
  area: LevelingArea;
  xPoints: number;
  yPoints: number;
  height: number;
  /** Work origin the area is in: the file's own (selected first in `lines`), or the active one. */
  wcs: string | undefined;
  file: { id: string; name: string; sdPath: string; uploaded: boolean } | undefined;
  /** Things to tell Will / to act on before proposing the plan. */
  notes: string[];
}

/** A file's toolpath for leveling: XY extent of its cutting moves (work coords), its work origin, and whether it changes tool before it cuts. */
export interface FileToolpath {
  cut: { minX: number; minY: number; maxX: number; maxY: number } | undefined;
  /** The WCS the file selects before its first cut, if any. */
  wcs: string | undefined;
  /** An M6 comes before the first cutting move. */
  toolChangeFirst: boolean;
  firstTool: number | undefined;
}

export function fileToolpath(text: string): FileToolpath {
  const r = run(text);
  const cuts = r.moves.filter((m) => m.kind === "feed" || m.kind === "arc");
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  const add = (mx: number, my: number, ox: number, oy: number) => {
    const x = mx - ox, y = my - oy;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  };
  for (const m of cuts) {
    add(m.from.x, m.from.y, m.offset.x, m.offset.y);
    add(m.to.x, m.to.y, m.offset.x, m.offset.y);
    if (m.path) for (let i = 0; i + 3 < m.path.length; i += 4) add(m.path[i]!, m.path[i + 1]!, m.offset.x, m.offset.y);
  }
  const firstCut = cuts[0]?.line ?? Infinity;
  const wcsEv = r.events.find((e) => e.type === "wcsSelect" && e.line <= firstCut);
  const tc = r.events.find((e) => e.type === "toolChange" && e.line < firstCut);
  return {
    cut: cuts.length > 0 && Number.isFinite(minX) ? { minX, minY, maxX, maxY } : undefined,
    wcs: wcsEv?.type === "wcsSelect" ? wcsEv.wcs : undefined,
    toolChangeFirst: tc !== undefined,
    firstTool: tc?.type === "toolChange" && tc.tool !== null ? tc.tool : undefined,
  };
}

const r3 = (v: number) => Math.round(v * 1000) / 1000;

export class LevelingService extends EventEmitter<{ change: [LevelingState] }> {
  private grid: LevelingGrid | undefined;
  private maxDelta: number | undefined;
  /** The last leveling command sent, so the grid it starts knows its work area and file. */
  private armed: { line: string; area: LevelingArea; at: number; queued: boolean; file: string | undefined; wcs: string | undefined } | undefined;
  /** What prepare() built last, by M495 line: its work origin and file. */
  private built = new Map<string, { wcs: string | undefined; file: string | undefined }>();
  private limitsCache: LevelingLimits | undefined;

  constructor(private deps: LevelingDeps) {
    super();
    this.grid = deps.store.getState<LevelingGrid>(GRID_KEY);
    // A grid still "probing" when the server stopped never finished as far as we know.
    if (this.grid?.status === "probing") this.grid = { ...this.grid, status: "failed", message: "The server restarted while it probed" };
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  start(): void {
    this.deps.driver.on("sent", (line) => this.onSent(line));
    this.deps.driver.on("text", (line) => this.onText(line));
    this.deps.driver.on("status", (st) => this.onStatus(st));
  }

  get state(): LevelingState {
    return { active: this.maxDelta !== undefined, maxDelta: this.maxDelta, grid: this.grid };
  }

  private changed(): void {
    this.emit("change", this.state);
  }

  private onSent(line: string): void {
    const t = line.trim();
    const lv = parseLevelingCommand(t);
    if (lv) {
      const cmd = t.replace(/^buffer\s+/i, "");
      const b = this.built.get(cmd);
      this.armed = { line: cmd, area: lv.area, at: this.now(), queued: /^buffer\s/i.test(t), file: b?.file, wcs: b?.wcs };
      return;
    }
    const play = /^play\s+(\S.*)$/i.exec(t);
    if (play && this.armed?.queued) this.armed = { ...this.armed, file: play[1]!.trim(), queued: false };
  }

  private onText(raw: string): void {
    const l = parseLevelingLine(raw);
    if (!l) return;
    const at = this.now();
    if (l.kind === "cleared") {
      this.deps.store.log("machine", "leveling.cleared", {});
      this.changed();
      return;
    }
    // A grid starts with M495's "Auto leveling, grid:" or, for a bare G32, with "Probe start ht:".
    if (l.kind === "begin" || (l.kind === "start" && this.grid?.status !== "probing")) {
      const a = this.armed && at - this.armed.at < ARM_MS ? this.armed : undefined;
      this.armed = undefined;
      this.grid = emptyGrid(at, { area: a?.area, wcs: a?.wcs, file: a?.file });
    }
    if (!this.grid || this.grid.status !== "probing") return;
    this.grid = applyLevelingLine(this.grid, l, at);
    if (this.grid.status !== "probing") {
      this.deps.store.setState(GRID_KEY, this.grid);
      const g = this.grid;
      this.deps.store.log("machine", g.status === "done" ? "leveling.done" : "leveling.failed", {
        points: g.samples.length,
        grid: g.xPoints && g.yPoints ? `${g.xPoints}x${g.yPoints}` : undefined,
        range: g.range,
        maxFromStart: g.maxFromStart,
        area: g.area,
        file: g.file,
        message: g.message,
      });
    }
    this.changed();
  }

  private onStatus(st: MachineStatus): void {
    const d = levelingMaxDelta(st);
    if (d === this.maxDelta) return;
    const flipped = (d === undefined) !== (this.maxDelta === undefined);
    this.maxDelta = d;
    if (flipped) this.deps.store.log("machine", d === undefined ? "leveling.off" : "leveling.on", { maxDelta: d });
    this.changed();
  }

  /** The firmware's grid limits from config.txt (cached; the firmware defaults if unreadable). */
  async limits(): Promise<LevelingLimits> {
    if (this.limitsCache) return this.limitsCache;
    const get = async (k: string): Promise<string | undefined> => {
      const r = parseConfigGet(await this.deps.driver.command(`config-get sd leveling-strategy.rectangular-grid.${k}`, "server"));
      return r?.value?.trim();
    };
    try {
      if (this.deps.jobActive()) throw new Error("job active");
      const [enable, size, gx, gy, hl] = [await get("enable"), await get("size"), await get("grid_x_size"), await get("grid_y_size"), await get("height_limit")];
      const sz = configNumber(size) ?? FIRMWARE_DEFAULT_GRID_SIZE;
      this.limitsCache = {
        enabled: enable === undefined ? undefined : /^(true|1)\b/i.test(enable),
        maxPoints: (configNumber(gx) ?? sz) * (configNumber(gy) ?? sz),
        heightLimit: configNumber(hl),
        source: "machine",
      };
      return this.limitsCache;
    } catch {
      return { enabled: undefined, maxPoints: FIRMWARE_DEFAULT_GRID_SIZE ** 2, heightLimit: undefined, source: "defaults" };
    }
  }

  /** A library file by id, name, or SD path (newest of that name). */
  findFile(ref: string): LibraryFile | undefined {
    const byId = this.deps.library.get(ref);
    if (byId) return byId;
    const name = ref.slice(ref.lastIndexOf("/") + 1);
    return this.deps.library
      .list()
      .filter((f) => f.name === name)
      .sort((a, b) => b.addedAt - a.addedAt)[0];
  }

  /**
   * The plan lines for auto-leveling: `buffer M495 …` + `play` for a file (the firmware levels just
   * before the file's first line), or a bare `M495 …` to level now. Uploads the library file to
   * the SD card when it isn't there yet (MD5 check), so `play` finds it.
   */
  async prepare(input: LevelingPrepareInput): Promise<LevelingPrepared> {
    const notes: string[] = [];
    const lib = input.file !== undefined ? this.findFile(input.file) : undefined;
    const play = input.play ?? input.file !== undefined;
    if (play && input.file === undefined) throw new Error("play needs a file");
    if (input.file !== undefined && !lib && !input.area) {
      throw new Error(`"${input.file}" isn't in the library, so its toolpath extent is unknown: add it to the library, or give area {x, y, width, depth} (work mm)`);
    }
    const path = lib ? fileToolpath(new TextDecoder().decode(this.deps.library.bytes(lib.id))) : undefined;

    let area: LevelingArea;
    if (input.area) area = input.area;
    else {
      const c = path?.cut;
      if (!c) throw new Error(input.file === undefined ? "Give a file or an area {x, y, width, depth} (work mm)" : `${lib?.name ?? input.file} has no cutting moves to level under`);
      const inset = input.inset ?? 0;
      area = { x: r3(c.minX + inset), y: r3(c.minY + inset), width: r3(c.maxX - c.minX - 2 * inset), depth: r3(c.maxY - c.minY - 2 * inset) };
    }
    const spec = { xPoints: input.xPoints ?? LEVELING_DEFAULTS.xPoints, yPoints: input.yPoints ?? LEVELING_DEFAULTS.yPoints, height: input.height ?? LEVELING_DEFAULTS.height };
    const lim = await this.limits();
    if (lim.enabled === false) throw new Error("Auto-leveling is off in the machine's config (leveling-strategy.rectangular-grid.enable is false)");
    checkLevelingSpec(area, spec, lim.maxPoints);
    if (lim.source === "defaults") notes.push(`Couldn't read the grid limit from the machine; assumed the firmware default (${lim.maxPoints} points).`);

    if (play && path && !path.toolChangeFirst) {
      throw new Error(
        `${lib!.name} cuts before any tool change (M6), so after leveling it would run with the probe in the spindle. ` +
          "Level first (play: false), change to the cutter (M6 Tn), then play the file in a later step.",
      );
    }

    const cmd = levelingCommand(area, { ...spec, zeroZ: input.zeroZ === true });
    const lines: string[] = [];
    const wcs = path?.wcs;
    if (wcs) lines.push(wcs);
    let file: LevelingPrepared["file"];
    if (play) {
      const name = lib ? lib.name : input.file!.slice(input.file!.lastIndexOf("/") + 1);
      const sdPath = `${SD_GCODE_DIR}/${name}`;
      // Plan lines go to the machine as written, so a name the firmware needs escaped can't be played from one.
      if (escapePath(sdPath) !== sdPath) throw new Error(`"${name}" has a space or one of ? & ! ~ in its name, which a plan's play line can't carry: rename the file`);
      let uploaded = false;
      if (lib) {
        if (this.deps.jobActive()) throw new Error("A job is active: wait for it to end before preparing another");
        uploaded = !(await this.deps.driver.upload(sdPath, this.deps.library.bytes(lib.id))).skipped;
      } else notes.push(`${name} isn't in the library: the area is yours, and the file must already be on the SD card at ${sdPath}.`);
      file = lib ? { id: lib.id, name, sdPath, uploaded } : undefined;
      lines.push(`buffer ${cmd}`, `play ${sdPath}`);
    } else lines.push(cmd);
    this.built.set(cmd, { wcs, file: file?.sdPath });

    notes.push(
      `Grid heights are relative to its first corner, X${area.x} Y${area.y} (work${wcs ? `, ${wcs}` : ""}). ` +
        (input.zeroZ
          ? "zeroZ: the macro probes Z there and sets the work origin's Z zero first."
          : "Z zero must be set at that corner (probe it there, or use zeroZ): a Z zero set elsewhere is off by the surface height difference."),
    );
    notes.push("If a cutter is in, the Z1 first asks Will to put the probe in and measures it; the probe stays in after leveling" + (play ? ", and the file's own M6 changes back." : "."));
    notes.push("Leveling stays on after this, until M370 or a reset: clear it (M370) before a job on other stock.");
    if (wcs === undefined && path) notes.push("The file doesn't select a work origin, so the active one is used for both the grid and the cut.");
    if (lim.heightLimit !== undefined) notes.push(`The firmware fades compensation out above machine Z ${lim.heightLimit}.`);
    return { lines, area, xPoints: spec.xPoints, yPoints: spec.yPoints, height: spec.height, wcs, file, notes };
  }

  /** `M375.1`: the grid the firmware holds now, as rows of heights (relative to the first point). */
  async readMachineGrid(): Promise<number[][]> {
    const reply = await this.deps.driver.command("M375.1", "server");
    return reply
      .map((l) => l.trim())
      .filter((l) => /^-?\d/.test(l))
      .map((l) => l.split(/\s+/).map(Number).filter(Number.isFinite));
  }
}
