import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { entryPlunges } from "@spindlemate/gcode";
import { parseGcodeTools, type FileStats, type LibraryFile } from "@spindlemate/protocol";

export type Analyzer = (text: string) => FileStats | undefined;

/** Server-side G-code library: bytes on disk, metadata + stats in SQLite. */
export class Library {
  constructor(
    private db: Database.Database,
    private dir: string,
    private analyze: Analyzer,
    /** Stats with another estimateVersion are recomputed at startup. Undefined: never. */
    private estimateVersion: number | undefined = undefined,
  ) {
    mkdirSync(dir, { recursive: true });
    db.exec(`CREATE TABLE IF NOT EXISTS files (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, size INTEGER NOT NULL, md5 TEXT NOT NULL,
      added_at INTEGER NOT NULL, stats TEXT
    )`);
    this.backfillHeaderTools();
  }

  /**
   * Files analysed before stats had headerTools or entryPlunges get them now (header tools from the
   * first 64 KB), and files with an older time estimate are analysed again.
   */
  private backfillHeaderTools(): void {
    const rows = this.db.prepare("SELECT id, stats FROM files WHERE stats IS NOT NULL").all() as { id: string; stats: string }[];
    const upd = this.db.prepare("UPDATE files SET stats = ? WHERE id = ?");
    for (const r of rows) {
      const stats = JSON.parse(r.stats) as FileStats;
      const staleEstimate = this.estimateVersion !== undefined && stats.estimateVersion !== this.estimateVersion;
      if (stats.headerTools !== undefined && stats.entryPlunges !== undefined && !staleEstimate) continue;
      let text: string;
      try {
        text = readFileSync(join(this.dir, r.id)).toString("utf8");
      } catch {
        continue;
      }
      if (staleEstimate) {
        let fresh: FileStats | undefined;
        try {
          fresh = this.analyze(text);
        } catch {
          fresh = undefined;
        }
        if (fresh) {
          upd.run(JSON.stringify(fresh), r.id);
          continue;
        }
      }
      upd.run(JSON.stringify({ ...stats, headerTools: stats.headerTools ?? parseGcodeTools(text.slice(0, 65536)), entryPlunges: stats.entryPlunges ?? entryPlunges(text) }), r.id);
    }
  }

  list(): LibraryFile[] {
    const rows = this.db.prepare("SELECT * FROM files ORDER BY added_at DESC").all() as Row[];
    return rows.map(toFile);
  }

  get(id: string): LibraryFile | undefined {
    const r = this.db.prepare("SELECT * FROM files WHERE id = ?").get(id) as Row | undefined;
    return r ? toFile(r) : undefined;
  }

  bytes(id: string): Uint8Array {
    return new Uint8Array(readFileSync(join(this.dir, id)));
  }

  add(name: string, bytes: Uint8Array): LibraryFile {
    const clean = sanitizeName(name);
    const id = randomUUID();
    writeFileSync(join(this.dir, id), bytes);
    let stats: FileStats | undefined;
    try {
      stats = this.analyze(new TextDecoder().decode(bytes));
    } catch {
      stats = undefined;
    }
    const file: LibraryFile = {
      id,
      name: clean,
      size: bytes.length,
      md5: createHash("md5").update(bytes).digest("hex"),
      addedAt: Date.now(),
      stats,
    };
    this.db
      .prepare("INSERT INTO files (id, name, size, md5, added_at, stats) VALUES (?, ?, ?, ?, ?, ?)")
      .run(file.id, file.name, file.size, file.md5, file.addedAt, stats ? JSON.stringify(stats) : null);
    return file;
  }

  remove(id: string): void {
    this.db.prepare("DELETE FROM files WHERE id = ?").run(id);
    rmSync(join(this.dir, id), { force: true });
  }
}

interface Row {
  id: string;
  name: string;
  size: number;
  md5: string;
  added_at: number;
  stats: string | null;
}

function toFile(r: Row): LibraryFile {
  return { id: r.id, name: r.name, size: r.size, md5: r.md5, addedAt: r.added_at, stats: r.stats ? (JSON.parse(r.stats) as FileStats) : undefined };
}

/** Keep a safe flat filename for the SD card. */
export function sanitizeName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? "file.nc";
  const cleaned = base.replace(/[^\w.\- ]/g, "_").trim() || "file.nc";
  return /\.(nc|gcode|ngc|tap|cnc|txt)$/i.test(cleaned) ? cleaned : `${cleaned}.nc`;
}
