/**
 * Set the login password: `echo 'secret' | pnpm --filter server passwd` (or type it, then Ctrl-D).
 * Writes straight to the SQLite db (DB_PATH), so a running server picks it up immediately.
 * An empty password clears it and disables auth.
 */
import { fileURLToPath } from "node:url";
import { Auth } from "./auth.js";
import { Settings } from "./settings.js";
import { Store } from "./store.js";

const chunks: Buffer[] = [];
for await (const c of process.stdin) chunks.push(c as Buffer);
const password = Buffer.concat(chunks).toString("utf8").replace(/\r?\n$/, "");

const store = new Store(process.env["DB_PATH"] ?? fileURLToPath(new URL("../../../data/events.db", import.meta.url)));
const settings = new Settings(store.db);
if (password === "") {
  settings.set("auth", { passwordHash: undefined });
  console.log("Password cleared: auth is disabled.");
} else {
  try {
    new Auth(store.db, settings).setPassword(password);
    store.log("cli", "password_set", {});
    console.log("Password set. All existing sessions were signed out.");
  } catch (e) {
    console.error((e as Error).message);
    process.exitCode = 1;
  }
}
store.close();
