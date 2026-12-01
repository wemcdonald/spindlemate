import { mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { Auth } from "../src/auth.js";
import { CameraBroker, type CameraSource } from "../src/camera.js";
import { DEFAULT_DRIVER_OPTIONS, MachineDriver } from "../src/driver.js";
import { JobService } from "../src/jobs.js";
import { Library } from "../src/library.js";
import { Settings } from "../src/settings.js";
import { Store } from "../src/store.js";
import { tcpTransport } from "../src/transport.js";
import { createDemoPart, DEMO_MODEL_PATH } from "../src/projects/demo.js";
import { contentTypeOf, registerProjects } from "../src/projects/register.js";
import { MENORAH_PROFILE, menorahInsertStl, revolveStl } from "../src/projects/demoModel.js";
import { parseProcessYaml, processToYaml } from "../src/projects/process.js";
import { toModelPlacement, fromModelPlacement } from "../src/projects/model.js";
import { FakeJobs, projectsRig } from "./support/projects.js";
import { rig } from "./support/scripted.js";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

class NullSource implements CameraSource {
  start(): void {}
  stop(): void {}
}

async function setup(password?: string) {
  const r = rig();
  const jobs = new FakeJobs(r.library);
  const pr = projectsRig({ store: r.store, plans: r.plans, jobs, library: r.library, machine: { connection: "connected", lastStatus: undefined, homed: true } });
  cleanups.push(pr.cleanup);
  const part = await createDemoPart(pr.projects.parts);
  const driver = new MachineDriver({ ...DEFAULT_DRIVER_OPTIONS, host: undefined, transport: tcpTransport, readOnly: false, discoveryPort: undefined });
  const store = new Store(":memory:");
  cleanups.push(() => store.close());
  const library = new Library(store.db, mkdtempSync(join(tmpdir(), "mc-lib-")), () => undefined);
  const settings = new Settings(store.db);
  const auth = new Auth(store.db, settings);
  if (password) await auth.setPassword(password);
  const app = await buildApp({
    driver,
    store,
    library,
    jobs: new JobService(driver, library),
    settings,
    auth,
    camera: new CameraBroker(new NullSource()),
    webDist: undefined,
    jogHeartbeatTimeoutMs: 400,
    logger: false,
    plugins: [async (a, { broadcast }) => registerProjects(a, pr.projects, { broadcast })],
  });
  cleanups.push(() => app.close());
  return { app, part, parts: pr.projects.parts };
}

describe("GET /api/parts/:id/files/*", () => {
  it("streams a part file with its content type and an md5 ETag; If-None-Match gives 304", async () => {
    const { app, part } = await setup();
    const url = `/api/parts/${part.id}/files/${DEMO_MODEL_PATH}`;
    const res = await app.inject({ method: "GET", url });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("model/stl");
    const bytes = res.rawPayload;
    expect(bytes.equals(Buffer.from(menorahInsertStl()))).toBe(true);
    const etag = `"${createHash("md5").update(bytes).digest("hex")}"`;
    expect(res.headers["etag"]).toBe(etag);
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    const again = await app.inject({ method: "GET", url, headers: { "if-none-match": etag } });
    expect(again.statusCode).toBe(304);
    expect(again.rawPayload.length).toBe(0);
    const md = await app.inject({ method: "GET", url: `/api/parts/${part.id}/files/PART.md` });
    expect(md.headers["content-type"]).toBe("text/plain; charset=utf-8");
    expect(md.body).toMatch(/# Menorah insert/);
  });

  it("refuses paths outside the part, inside .git, and symlinks that escape", async () => {
    const { app, part, parts } = await setup();
    const outside = mkdtempSync(join(tmpdir(), "mc-outside-"));
    writeFileSync(join(outside, "secret.txt"), "nope");
    symlinkSync(join(outside, "secret.txt"), join(parts.path(part.id), "escape.txt"));
    const bad = [
      "../../etc/passwd",
      "..%2F..%2Fetc%2Fpasswd",
      "models/..%2F..%2F..%2Fetc%2Fpasswd",
      "%2Fetc%2Fpasswd",
      ".git/config",
      "models/%2E%2E/%2E%2E/x",
      "escape.txt",
    ];
    for (const p of bad) {
      const res = await app.inject({ method: "GET", url: `/api/parts/${part.id}/files/${p}` });
      expect([400, 404], `${p} -> ${res.statusCode} ${res.body}`).toContain(res.statusCode);
      expect(res.body).not.toMatch(/nope|root:/);
    }
    expect((await app.inject({ method: "GET", url: `/api/parts/${part.id}/files/models/missing.stl` })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: `/api/parts/no-such-part/files/PART.md` })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: `/api/parts/..%2F..%2Fetc/files/passwd` })).statusCode).toBe(404);
  });

  it("is behind the /api auth guard like the rest of the API", async () => {
    const { app, part } = await setup("correct horse battery");
    const res = await app.inject({ method: "GET", url: `/api/parts/${part.id}/files/${DEMO_MODEL_PATH}` });
    expect(res.statusCode).toBe(401);
  });

  it("content types", () => {
    expect(contentTypeOf("a/b.STL")).toBe("model/stl");
    expect(contentTypeOf("x.glb")).toBe("model/gltf-binary");
    expect(contentTypeOf("x.step")).toBe("model/step");
    expect(contentTypeOf("x.svg")).toBe("text/plain; charset=utf-8");
    expect(contentTypeOf("x.weird")).toBe("application/octet-stream");
  });
});

describe("model placement (part.yaml / setup model:)", () => {
  it("the demo setup 2 and part.yaml carry the model; YAML round-trips", async () => {
    const { part, parts } = await setup();
    expect(part.manifest.model).toEqual({ file: DEMO_MODEL_PATH, units: "mm", transform: { translate: { x: 0, y: 0, z: 0 }, rotateDeg: { x: 0, y: 0, z: 0 }, origin: "wcs" } });
    expect(part.files.find((f) => f.path === DEMO_MODEL_PATH)?.kind).toBe("cad");
    const yaml = parts.readWorking(part.id, "process.yaml").toString();
    const proc = parseProcessYaml(yaml, part.id);
    expect(proc.setups.find((s) => s.id === "setup2")?.model?.file).toBe(DEMO_MODEL_PATH);
    expect(proc.setups.find((s) => s.id === "setup1")?.model).toBeUndefined();
    expect(parseProcessYaml(processToYaml(proc), part.id)).toEqual(proc);
  });

  it("shorthand, defaults, inch, machine origin; bad paths and formats are refused", () => {
    expect(toModelPlacement("m/a.step")).toMatchObject({ file: "m/a.step", units: "mm", transform: { origin: "wcs" } });
    const full = toModelPlacement({ file: "m/a.3mf", units: "inch", transform: { translate: { z: 5 }, rotateDeg: { y: 90 }, origin: "machine" } });
    expect(full).toEqual({ file: "m/a.3mf", units: "inch", transform: { translate: { x: 0, y: 0, z: 5 }, rotateDeg: { x: 0, y: 90, z: 0 }, origin: "machine" } });
    expect(fromModelPlacement(full)).toEqual({ file: "m/a.3mf", units: "inch", transform: { translate: { x: 0, y: 0, z: 5 }, rotateDeg: { x: 0, y: 90, z: 0 }, origin: "machine" } });
    expect(fromModelPlacement(toModelPlacement("m/a.step"))).toBe("m/a.step");
    const base = "id: main\nname: P\nsetups:\n  - id: s1\n    wcs: G54\n    model: ";
    expect(() => parseProcessYaml(`${base}../outside.stl\nops: []\n`, "p")).toThrow(/inside the part repo/);
    expect(() => parseProcessYaml(`${base}part.dwg\nops: []\n`, "p")).toThrow(/\.stl, \.obj/);
    expect(() => parseProcessYaml(`${base}{ file: a.stl, units: furlong }\nops: []\n`, "p")).toThrow();
  });

  it("the generated demo STL is closed with outward normals (positive volume, ~ the revolved profile's)", () => {
    const stl = Buffer.from(revolveStl(MENORAH_PROFILE, 96));
    const n = stl.readUInt32LE(80);
    expect(stl.length).toBe(84 + n * 50);
    let vol = 0;
    for (let i = 0; i < n; i++) {
      const o = 84 + i * 50 + 12;
      const p = (k: number) => [stl.readFloatLE(o + k * 12), stl.readFloatLE(o + k * 12 + 4), stl.readFloatLE(o + k * 12 + 8)] as const;
      const [a, b, c] = [p(0), p(1), p(2)];
      vol += (a[0] * (b[1] * c[2] - b[2] * c[1]) - a[1] * (b[0] * c[2] - b[2] * c[0]) + a[2] * (b[0] * c[1] - b[1] * c[0])) / 6;
    }
    // Pappus: V = 2π ∮ ... ; compare with a cylinder estimate instead: stem + flange - dish
    const stem = Math.PI * 10 * 10 * 22, flange = Math.PI * 16 * 16 * 8;
    expect(vol).toBeGreaterThan(0);
    expect(vol).toBeLessThan(stem + flange);
    expect(vol).toBeGreaterThan(stem + flange * 0.5);
  });
});
