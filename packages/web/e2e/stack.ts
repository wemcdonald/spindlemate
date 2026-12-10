/**
 * Starts fake-z1 + the real server (serving the built web app) on free local ports, with a temp
 * DB and files dir. Never touches a real machine or the live server on :8080.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const TSX = join(ROOT, "node_modules/.bin/tsx");

export interface Stack {
  baseUrl: string;
  stop: () => Promise<void>;
}

function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const s = createServer();
    s.unref();
    s.on("error", rej);
    s.listen(0, "127.0.0.1", () => {
      const a = s.address();
      const port = typeof a === "object" && a ? a.port : 0;
      s.close(() => res(port));
    });
  });
}

async function waitFor(url: string, ms: number): Promise<void> {
  const end = Date.now() + ms;
  let last: unknown;
  while (Date.now() < end) {
    try {
      const r = await fetch(url);
      if (r.ok) return;
      last = r.status;
    } catch (e) {
      last = e;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`timed out waiting for ${url}: ${String(last)}`);
}

function run(name: string, script: string, env: Record<string, string>, log: string[]): ChildProcess {
  const p = spawn(TSX, [script], { cwd: ROOT, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  const take = (b: Buffer) => log.push(`[${name}] ${b.toString().trimEnd()}`);
  p.stdout?.on("data", take);
  p.stderr?.on("data", take);
  return p;
}

export async function startStack(): Promise<Stack> {
  const dir = mkdtempSync(join(tmpdir(), "z1-e2e-"));
  const machinePort = await freePort();
  const port = await freePort();
  const log: string[] = [];
  // the demo part (menorah insert: rotary setup 2, generated STL) in a temp parts dir
  const partsDir = join(dir, "parts");
  const demo = spawnSync(TSX, ["scripts/demo-part.ts"], { cwd: ROOT, env: { ...process.env, PARTS_DIR: partsDir, DB_PATH: join(dir, "events.db") }, encoding: "utf8" });
  if (demo.status !== 0) throw new Error(`demo part failed: ${demo.stderr || demo.stdout}`);
  // an untracked STEP next to it, so the Part tab exercises the STEP reader (occt-import-js' own 10 mm test cube)
  const occtDir = dirname(createRequire(import.meta.url).resolve("occt-import-js/package.json"));
  copyFileSync(join(occtDir, "test/testfiles/cube-10x10mm/Cube 10x10.stp"), join(partsDir, "menorah-insert", "models", "cube-10mm.step"));
  // Makera's cutter catalog: a made-up stand-in for Studio's makera_library.db
  const makeraLib = join(dir, "makera_library.db");
  const lib = spawnSync(TSX, ["scripts/fake-makera-library.ts", makeraLib], { cwd: ROOT, encoding: "utf8" });
  if (lib.status !== 0) throw new Error(`fake Makera library failed: ${lib.stderr || lib.stdout}`);
  const fake = run("fake-z1", "packages/makera-z1/src/sim/main.ts", { FAKE_Z1_PORT: String(machinePort), FAKE_Z1_NAME: "Makera_Z1_E2E" }, log);
  const server = run(
    "server",
    "packages/server/src/main.ts",
    {
      MACHINE_HOST: "127.0.0.1",
      MACHINE_PORT: String(machinePort),
      DISCOVERY_PORT: "off",
      READ_ONLY: "0",
      BIND: "127.0.0.1",
      PORT: String(port),
      DB_PATH: join(dir, "events.db"),
      FILES_DIR: join(dir, "files"),
      CONFIG_BACKUP_DIR: join(dir, "config-backups"),
      MAKERA_LIBRARY_DB: makeraLib,
      PARTS_DIR: partsDir,
      // the e2e build (vite build --outDir dist-e2e), not the dist/ the live server serves
      WEB_DIST: join(ROOT, "packages/web/dist-e2e"),
      // never reach a real AI provider from a test: no keys, and the SDK pointed at a dead port
      AI_API_KEY: "",
      ANTHROPIC_API_KEY: "",
      ANTHROPIC_AUTH_TOKEN: "",
      ANTHROPIC_BASE_URL: "http://127.0.0.1:9",
      OPENAI_API_KEY: "",
      GEMINI_API_KEY: "",
      GOOGLE_API_KEY: "",
      XAI_API_KEY: "",
      OPENROUTER_API_KEY: "",
      AI_PROVIDER: "",
      AI_MODEL: "",
      AI_BASE_URL: "",
    },
    log,
  );
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    await waitFor(`${baseUrl}/api/health`, 30000);
  } catch (e) {
    fake.kill();
    server.kill();
    writeFileSync(join(dir, "stack.log"), log.join("\n"));
    throw new Error(`${String(e)}\n${log.slice(-30).join("\n")}`);
  }
  const stop = async () => {
    for (const p of [server, fake]) p.kill("SIGTERM");
    await new Promise((r) => setTimeout(r, 300));
    for (const p of [server, fake]) if (p.exitCode === null) p.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  };
  return { baseUrl, stop };
}
