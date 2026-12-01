/**
 * Create (or refresh) the demo part "menorah-insert" as a controller-owned local git repo, with
 * the menorah process (Op10 cut setup 1 -> Op20 move to rotary -> Op30 align -> Op40 probe axis
 * + X0 -> Op50 rough -> Op60 measure stem -> Op70 finish allowance -> Op80 finish), its brief and
 * placeholder G-code, and register the process version in the controller database.
 *
 *   PATH="$HOME/.nvm/versions/node/v22.14.0/bin:$PATH" npx tsx scripts/demo-part.ts
 *
 * Env: PARTS_DIR (default data/parts), DB_PATH (default data/events.db). Touches no machine.
 * Then open the part in the UI and create a run (quantity 9).
 */
import { fileURLToPath } from "node:url";
import { Store } from "../packages/server/src/store.js";
import { ProcessVersions } from "../packages/server/src/projects/process.js";
import { PartStore } from "../packages/server/src/projects/parts.js";
import { createDemoPart } from "../packages/server/src/projects/demo.js";

const partsDir = process.env["PARTS_DIR"] ?? fileURLToPath(new URL("../data/parts", import.meta.url));
const dbPath = process.env["DB_PATH"] ?? fileURLToPath(new URL("../data/events.db", import.meta.url));

const store = new Store(dbPath);
const parts = new PartStore({ dir: partsDir, processes: new ProcessVersions(store.db), log: (s, t, p) => store.log(s, t, p) });
const d = await createDemoPart(parts);
const proc = d.processes[0];
console.log(`Part ${d.name} (${d.id}) at ${parts.path(d.id)}`);
console.log(`HEAD ${d.head?.slice(0, 8)} on branch controller; process ${proc ? `${proc.id} v${proc.version}, ${proc.ops} ops` : `missing: ${parts.processError(d.id)}`}`);
console.log(`Files: ${d.files.map((f) => f.path).join(", ")}`);
store.close();
