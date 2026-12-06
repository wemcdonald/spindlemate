import Database from "better-sqlite3";
import { readFileSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";

const SQL = fileURLToPath(new URL("../fixtures/makera-library.sql", import.meta.url));

/** A stand-in for Makera Studio's makera_library.db at `path` (made-up cutters and data). */
export function writeFakeMakeraLibrary(path: string): void {
  rmSync(path, { force: true });
  const db = new Database(path);
  db.exec(readFileSync(SQL, "utf8"));
  db.close();
}
