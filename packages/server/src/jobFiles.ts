/**
 * Files and runs for the copilot and MCP agents, the same things Will does from the Files panel
 * and the job strip:
 *
 * - save G-code to the server library (the agent wrote or edited it),
 * - copy a library file to the machine's SD card (MD5 check, so an identical file is not re-sent),
 * - load a file in Will's job strip and on the bed (what Run would start),
 * - prepare a run: upload the file, load it, and return the `play` line for ONE plan step, with
 *   the checks Will's Run button makes (tools on hand, tool change first, homing, leveling).
 *
 * Nothing here moves the machine. Starting the file stays with a plan Will approves.
 */
import { EventEmitter } from "node:events";
import {
  escapePath,
  gcodeToolLabel,
  missingTools,
  parseGcodeTools,
  toolStock,
  type CuttingTool,
  type FileEntry,
  type LevelingState,
  type LibraryFile,
  type MachineStatus,
} from "@spindlemate/protocol";
import { entryPlungeText, entryPlunges } from "@spindlemate/gcode";
import { SD_GCODE_DIR } from "./jobs.js";
import { fileToolpath } from "./leveling.js";
import { sanitizeName, type Library } from "./library.js";

export interface JobFilesDeps {
  driver: {
    upload(path: string, bytes: Uint8Array): Promise<{ skipped: boolean }>;
    readonly lastStatus: MachineStatus | undefined;
    readonly homed: boolean | undefined;
  };
  library: Library;
  /** Why the SD card can't be written now (a job or plan is running), or undefined. */
  busy: () => string | undefined;
  listSd: (dir: string) => Promise<FileEntry[]>;
  inventory?: () => readonly CuttingTool[];
  leveling?: () => LevelingState;
}

export interface JobFilesEvents {
  /** The library changed (a file was saved). */
  library: [];
  /** Show this library file in Will's job strip and on the bed. */
  load: [LibraryFile];
}

export interface SdUploadResult {
  sdPath: string;
  /** false: the card already had this exact file (MD5 match), nothing was sent */
  sent: boolean;
  /** The card had a different file of this name, now replaced. undefined: the listing failed. */
  replaced: boolean | undefined;
}

export interface RunPrepared {
  file: { id: string; name: string };
  sdPath: string;
  upload: SdUploadResult;
  /** For ONE plan step. */
  lines: string[];
  estimatedSec: number | undefined;
  bounds: unknown;
  /** Things to check or tell Will before proposing the step. */
  notes: string[];
}

/** An SD file name a plan's `play` line can carry as written: no spaces or ? & ! ~. */
export function sdName(name: string): string {
  return sanitizeName(name).replace(/[ ?&!~]/g, "_");
}

/** SD path -> what's unsafe about how the file starts, for library files that lower Z before moving over the work. */
export function entryWarnings(files: readonly LibraryFile[]): Record<string, string> {
  const out: Record<string, string> = {};
  // oldest first, so the newest file of a name wins
  for (const f of [...files].sort((a, b) => a.addedAt - b.addedAt)) {
    const e = f.stats?.entryPlunges?.[0];
    for (const p of [`${SD_GCODE_DIR}/${f.name}`, `${SD_GCODE_DIR}/${sdName(f.name)}`]) {
      if (e) out[p] = entryPlungeText(e);
      else delete out[p];
    }
  }
  return out;
}

/** SD path -> the work origins a library file selects (its stats; the newest file of a name wins). */
export function fileWorkOrigins(files: readonly LibraryFile[]): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const f of [...files].sort((a, b) => a.addedAt - b.addedAt)) {
    for (const p of [`${SD_GCODE_DIR}/${f.name}`, `${SD_GCODE_DIR}/${sdName(f.name)}`]) {
      if (f.stats) out[p] = f.stats.wcs;
      else delete out[p];
    }
  }
  return out;
}

const MAX_GCODE_BYTES = 20 * 1024 * 1024;

export class JobFiles extends EventEmitter<JobFilesEvents> {
  constructor(private deps: JobFilesDeps) {
    super();
  }

  list(): LibraryFile[] {
    return this.deps.library.list();
  }

  /** A library file by id, name, or SD path (newest of that name). */
  find(ref: string): LibraryFile {
    const byId = this.deps.library.get(ref);
    if (byId) return byId;
    const name = ref.slice(ref.lastIndexOf("/") + 1);
    const hit = this.deps.library
      .list()
      .filter((f) => f.name === name || sdName(f.name) === name)
      .sort((a, b) => b.addedAt - a.addedAt)[0];
    if (!hit) throw new Error(`No library file "${ref}". list_files shows the library; save_gcode adds one.`);
    return hit;
  }

  /** Save G-code to the library. The same name and content again returns the existing file. */
  save(name: string, content: string): { file: LibraryFile; existed: boolean } {
    const bytes = new TextEncoder().encode(content);
    if (bytes.length === 0) throw new Error("The file is empty");
    if (bytes.length > MAX_GCODE_BYTES) throw new Error(`The file is over ${MAX_GCODE_BYTES / 1024 / 1024} MB`);
    const clean = sanitizeName(name);
    const prev = this.deps.library.list().find((f) => f.name === clean && f.size === bytes.length && new TextDecoder().decode(this.deps.library.bytes(f.id)) === content);
    if (prev) return { file: prev, existed: true };
    const file = this.deps.library.add(clean, bytes);
    this.emit("library");
    return { file, existed: false };
  }

  /** Copy a library file to /sd/gcodes (MD5 check first). */
  async upload(ref: string): Promise<SdUploadResult & { file: LibraryFile }> {
    const file = this.find(ref);
    const reason = this.deps.busy();
    if (reason) throw new Error(`${reason}: the SD card can't be written now`);
    const sdPath = `${SD_GCODE_DIR}/${sdName(file.name)}`;
    let listed: boolean | undefined;
    try {
      const name = sdPath.slice(sdPath.lastIndexOf("/") + 1);
      listed = (await this.deps.listSd(SD_GCODE_DIR)).some((e) => !e.isDir && e.name === name);
    } catch {
      listed = undefined;
    }
    const { skipped } = await this.deps.driver.upload(sdPath, this.deps.library.bytes(file.id));
    return { file, sdPath, sent: !skipped, replaced: skipped ? false : listed };
  }

  /** Show a library file in Will's job strip and on the bed. */
  load(ref: string): LibraryFile {
    const file = this.find(ref);
    this.emit("load", file);
    return file;
  }

  /**
   * Upload and load a file, and return the `play` line for one plan step with the checks the Run
   * button makes. `wcs` (G54-G59) puts a work offset select before the play.
   */
  async prepareRun(ref: string, wcs?: string): Promise<RunPrepared> {
    const file = this.find(ref);
    const st = this.deps.driver.lastStatus;
    if (st && st.state !== "Idle") throw new Error(`The machine is ${st.state}: a job starts only from Idle`);
    const up = await this.upload(file.id);
    this.emit("load", file);

    const notes: string[] = [];
    if (this.deps.driver.homed !== true) notes.push("The machine may not be homed: the firmware ignores play until it is. Home first ($H) in an earlier step.");
    const text = new TextDecoder().decode(this.deps.library.bytes(file.id));
    const path = fileToolpath(text);
    const plunge = (file.stats?.entryPlunges ?? entryPlunges(text))[0];
    if (plunge) notes.push(`UNSAFE START: ${entryPlungeText(plunge)}. Don't run it as is: fix the file (save_gcode a copy that moves X Y, or lifts with G53 G0 Z-1, before lowering Z) or tell Will. The safety checker will ask Will about it too.`);
    if (path.cut && !path.toolChangeFirst) {
      const t = st?.tool?.number;
      notes.push(`The file cuts before any tool change (M6), so it cuts with the tool in the spindle now${t !== undefined ? ` (T${t})` : ""}. Make sure that is the right cutter, not the probe.`);
    }
    const inv = this.deps.inventory?.();
    const headerTools = file.stats?.headerTools ?? parseGcodeTools(text.slice(0, 65536));
    if (inv && headerTools.length > 0) {
      const missing = missingTools(toolStock(headerTools, inv));
      if (missing.length > 0) notes.push(`Will's tool list has none of: ${missing.map((m) => gcodeToolLabel(m.tool)).join(", ")}. Ask whether one is on hand before running.`);
    }
    const lev = this.deps.leveling?.();
    if (lev?.active) notes.push(`Auto-leveling compensation is still on${lev.maxDelta !== undefined ? ` (grid range ${lev.maxDelta.toFixed(3)} mm)` : ""}: the file runs with that grid's Z correction. On other stock or another area, clear it first (M370) or level again (leveling_prepare).`);
    if (wcs === undefined && path.wcs === undefined) notes.push("The file selects no work offset, so it runs in the active one: check that is the one zeroed on this stock (get_offsets).");
    if ((file.stats?.errors ?? 0) > 0 || (file.stats?.warnings ?? 0) > 0) notes.push(`The interpreter found ${file.stats?.errors ?? 0} errors and ${file.stats?.warnings ?? 0} warnings: get_file_stats has them.`);
    notes.push("Check the toolpath fits the stock and travel (get_file_stats bounds against the work offset) before proposing.");

    const playPath = up.sdPath;
    if (escapePath(playPath) !== playPath) throw new Error(`"${playPath}" needs escaping, which a plan's play line can't carry`);
    return {
      file: { id: file.id, name: file.name },
      sdPath: up.sdPath,
      upload: { sdPath: up.sdPath, sent: up.sent, replaced: up.replaced },
      lines: [...(wcs ? [wcs.toUpperCase()] : []), `play ${playPath}`],
      estimatedSec: file.stats?.estimatedSec,
      bounds: file.stats?.bounds,
      notes,
    };
  }
}
