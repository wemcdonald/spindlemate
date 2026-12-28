/**
 * The cutting-tool inventory: Makera's catalog read from (a stand-in for) Studio's library, the
 * inventory table, its HTTP routes, the WS broadcast, the copilot tools, and header tools on files.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { CatalogView, CuttingTool, ServerMessage } from "@spindlemate/protocol";
import { buildApp } from "../src/app.js";
import { analyzeGcode } from "../src/analyze.js";
import { Auth } from "../src/auth.js";
import { CameraBroker, type CameraSource } from "../src/camera.js";
import { CuttingTools, MakeraCatalog } from "../src/cuttingTools.js";
import { copilotCuttingTools, mcpCuttingTools, registerCuttingTools } from "../src/cuttingToolsPlugin.js";
import { DEFAULT_DRIVER_OPTIONS, MachineDriver } from "../src/driver.js";
import { JobService } from "../src/jobs.js";
import { Library } from "../src/library.js";
import { Settings } from "../src/settings.js";
import { Store } from "../src/store.js";
import { tcpTransport } from "makera-z1/node";
import { writeFakeMakeraLibrary } from "./support/makeraLibrary.js";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

class NullSource implements CameraSource {
  start(): void {}
  stop(): void {}
}

function inventory(libPath?: string) {
  const dir = mkdtempSync(join(tmpdir(), "mc-ct-"));
  const path = libPath ?? join(dir, "makera_library.db");
  if (!libPath) writeFakeMakeraLibrary(path);
  const store = new Store(":memory:");
  cleanups.push(() => store.close());
  const tools = new CuttingTools(store.db, new MakeraCatalog(path), (src, type, p) => store.log(src, type, p));
  return { store, tools, dir };
}

async function app() {
  const { store, tools } = inventory();
  const driver = new MachineDriver({ ...DEFAULT_DRIVER_OPTIONS, host: "127.0.0.1", port: 1, transport: tcpTransport, readOnly: false, discoveryPort: undefined });
  const settings = new Settings(store.db);
  const library = new Library(store.db, mkdtempSync(join(tmpdir(), "mc-lib-")), () => undefined);
  const sent: ServerMessage[] = [];
  const a = await buildApp({
    driver,
    store,
    library,
    jobs: new JobService(driver, library),
    settings,
    auth: new Auth(store.db, settings),
    camera: new CameraBroker(new NullSource()),
    webDist: undefined,
    jogHeartbeatTimeoutMs: 400,
    logger: false,
    plugins: [async (x) => registerCuttingTools(x, tools, (m) => sent.push(m))],
  });
  cleanups.push(() => a.close());
  const req = async <T>(method: "GET" | "POST" | "PATCH" | "DELETE", url: string, body?: unknown) => {
    const res = await a.inject({ method, url, ...(body !== undefined ? { payload: body as object } : {}) });
    return { status: res.statusCode, body: JSON.parse(res.body) as T };
  };
  return { req, sent, tools, store };
}

describe("Makera's catalog", () => {
  it("reads cutters with their cutting diameter, type, materials and metal rating", () => {
    const { tools } = inventory();
    const v = tools.catalog.view();
    expect(v.available).toBe(true);
    expect(v.cutters[0]).toMatchObject({ catalogId: "builtin:makera-laser", name: "Makera laser module (T8888)", type: "laser", builtIn: true });
    const by = (n: string) => v.cutters.find((c) => c.name === n)!;
    expect(by("3.175*2*12mm Flat End")).toMatchObject({ type: "flat", diameter: 2, shank: 3.175, fluteLength: 12, metal: false, materials: ["plastic", "wood"], makeraId: "900000000001", group: "Flat End · Single Flute Non Metal" });
    // an engraving bit cuts with its tip; a chamfer bit is sized by its body
    expect(by("3.175*0.2mm*30º Engraving(Metal)")).toMatchObject({ type: "engraver", diameter: 0.2 });
    expect(by("4mm*90º Chamfer")).toMatchObject({ type: "chamfer", diameter: 4, angle: 90 });
    expect(by("3.175*2.5*12mm Flat End(Metal)")).toMatchObject({ metal: true, materials: expect.arrayContaining(["aluminum", "copper", "plastic"]) });
    expect(tools.catalog.cuttingData("c-flat25m").find((d) => d.material === "6061 Aluminum")).toEqual({ material: "6061 Aluminum", group: "aluminum", rpm: 12000, feed: 450, plunge: 150, stepDown: 0.2, stepOver: 1.2, coolant: true });
  });

  it("says why when Studio's library isn't there, and custom tools still work", () => {
    const { tools, dir } = inventory(join(tmpdir(), "no-such-dir", "makera_library.db"));
    // Only the laser, which this app offers itself.
    expect(tools.catalog.view()).toMatchObject({ available: false, cutters: [{ catalogId: "builtin:makera-laser", type: "laser" }] });
    expect(tools.catalog.view().source).toMatch(/isn't at/);
    expect(() => tools.add({ catalogId: "c-flat2", count: 1 }, "ui")).toThrow(/No cutter/);
    expect(tools.add({ name: "Amana 46200", type: "flat", diameter: 3.175, materials: ["wood"], count: 4 }, "ui")).toMatchObject({ source: "custom", count: 4 });
    expect(dir).toBeTruthy();
  });
});

describe("the inventory", () => {
  it("adds a catalog cutter with its sizes, adds to the count when it's listed again, logs and announces changes", () => {
    const { tools, store } = inventory();
    const seen: CuttingTool[][] = [];
    tools.on("change", (l) => seen.push(l));
    const t = tools.add({ catalogId: "c-flat2", count: 2 }, "ui");
    expect(t).toMatchObject({ source: "makera", catalogId: "c-flat2", makeraId: "900000000001", name: "3.175*2*12mm Flat End", type: "flat", diameter: 2, count: 2, materials: ["plastic", "wood"] });
    expect(tools.add({ catalogId: "c-flat2", count: 1 }, "ui")).toMatchObject({ id: t.id, count: 3 });
    expect(tools.list()).toHaveLength(1);
    expect(tools.update(t.id, { count: 0 }, "copilot").count).toBe(0);
    expect(tools.summary()).toBe("1 tools (1 out)");
    tools.remove(t.id, "ui");
    expect(tools.list()).toEqual([]);
    expect(seen.map((l) => l.map((x) => x.count))).toEqual([[2], [3], [0], []]);
    const types = store.recent(10).map((e) => e.type);
    expect(types).toEqual(expect.arrayContaining(["cutting_tool.added", "cutting_tool.updated", "cutting_tool.removed"]));
    const upd = store.recent(10).find((e) => e.type === "cutting_tool.updated" && e.source === "copilot");
    expect(upd?.payload).toMatchObject({ count: { before: 3, after: 0 } });
  });

  it("checks custom tools and counts", () => {
    const { tools } = inventory();
    expect(() => tools.add({ name: "", type: "flat", diameter: 3, materials: [], count: 1 }, "ui")).toThrow(/name/);
    expect(() => tools.add({ name: "x", type: "spoon" as never, diameter: 3, materials: [], count: 1 }, "ui")).toThrow(/type/);
    expect(() => tools.add({ name: "x", type: "flat", diameter: 0, materials: [], count: 1 }, "ui")).toThrow(/diameter/);
    expect(() => tools.add({ name: "x", type: "flat", diameter: 3, materials: ["steel" as never], count: 1 }, "ui")).toThrow(/materials/);
    expect(() => tools.add({ name: "x", type: "flat", diameter: 3, materials: [], count: -1 }, "ui")).toThrow(/count/);
    expect(() => tools.add({ name: "x", type: "flat", diameter: 3, materials: [], count: 1.5 }, "ui")).toThrow(/count/);
    expect(() => tools.update("nope", { count: 1 }, "ui")).toThrow(/No tool/);
  });
});

describe("HTTP and WS", () => {
  it("lists, adds, changes and removes tools; bad input is a 400; every change is broadcast", async () => {
    const { req, sent } = await app();
    expect((await req<CatalogView>("GET", "/api/cutting-tools/catalog")).body.cutters).toHaveLength(9); // 8 from Studio, and the laser
    expect((await req<unknown[]>("GET", "/api/cutting-tools/catalog/c-flat25m/data")).body).toHaveLength(3);
    const added = await req<CuttingTool>("POST", "/api/cutting-tools", { catalogId: "c-flat6", count: 1 });
    expect(added.status).toBe(200);
    const custom = await req<CuttingTool>("POST", "/api/cutting-tools", { name: "6mm flat 3FL alu", type: "flat", diameter: 6, materials: ["aluminum"], count: 2 });
    expect(custom.body.source).toBe("custom");
    expect((await req("POST", "/api/cutting-tools", { name: "x", type: "flat", materials: [], count: 1 })).status).toBe(400);
    expect((await req<CuttingTool>("PATCH", `/api/cutting-tools/${added.body.id}`, { count: 0 })).body.count).toBe(0);
    expect((await req("PATCH", "/api/cutting-tools/nope", { count: 1 })).status).toBe(400);
    expect((await req("DELETE", `/api/cutting-tools/${custom.body.id}`)).status).toBe(200);
    const list = await req<CuttingTool[]>("GET", "/api/cutting-tools");
    expect(list.body.map((t) => [t.name, t.count])).toEqual([["6*22mm Flat End", 0]]);
    expect(sent.filter((m) => m.type === "cuttingTools").map((m) => (m.type === "cuttingTools" ? m.tools.length : -1))).toEqual([1, 2, 2, 1]);
  });
});

describe("the laser", () => {
  it("adds from the built-in entry with no settings, and keeps the settings that worked per material", () => {
    const { tools } = inventory();
    const l = tools.add({ catalogId: "builtin:makera-laser", count: 1 }, "ui");
    expect(l).toMatchObject({ source: "makera", type: "laser", diameter: 0, laser: [] });
    expect(tools.catalog.cuttingData("builtin:makera-laser")).toEqual([]);
    const set = [{ material: "pcb" as const, use: " silkscreen on FR4 ", power: 30, feed: 1000, passes: 1, notes: undefined }];
    expect(tools.update(l.id, { laser: set }, "ui").laser).toEqual([{ material: "pcb", use: "silkscreen on FR4", power: 30, feed: 1000, passes: 1, notes: undefined }]);
    expect(() => tools.update(l.id, { laser: [{ ...set[0]!, power: 0 }] }, "ui")).toThrow(/power must be a percentage/);
    expect(() => tools.update(l.id, { laser: [{ ...set[0]!, power: 150 }] }, "ui")).toThrow(/power/);
    expect(() => tools.update(l.id, { laser: [{ ...set[0]!, feed: -1 }] }, "ui")).toThrow(/feed/);
    expect(() => tools.update(l.id, { laser: [{ ...set[0]!, material: "steel" as never }] }, "ui")).toThrow(/material/);
    expect(() => tools.update(l.id, { laser: [{ ...set[0]!, passes: 0 }] }, "ui")).toThrow(/passes/);
    const flat = tools.add({ catalogId: "c-flat2", count: 1 }, "ui");
    expect(() => tools.update(flat.id, { laser: set }, "ui")).toThrow(/isn't a laser/);
    expect(flat.laser).toBeUndefined();
  });

  it("a custom laser needs no cutting diameter", () => {
    const { tools } = inventory();
    expect(tools.add({ name: "Other laser", type: "laser", diameter: undefined as never, materials: [], count: 1 }, "ui")).toMatchObject({ type: "laser", diameter: 0, laser: [] });
  });
});

describe("copilot tools", () => {
  const call = async (tools: CuttingTools, name: string, input: object) => {
    const t = copilotCuttingTools(tools).find((x) => x.name === name)!;
    return t.call(input, { conversationId: "c" });
  };

  it("records a laser's settings and lists them", async () => {
    const { tools } = inventory();
    const l = tools.add({ catalogId: "builtin:makera-laser", count: 1 }, "ui");
    const r = await call(tools, "cutting_tool_update", { toolId: l.id, laserSettings: [{ material: "pcb", use: "silkscreen on FR4", power: 30, feed: 1000 }] });
    expect(r).toMatchObject({ ok: true, result: { laserSettings: [{ material: "pcb", power: 30, feed: 1000, passes: 1 }] } });
    const list = await call(tools, "cutting_tools_list", { type: "laser" });
    expect(list).toMatchObject({ ok: true, result: { tools: [{ name: "Makera laser module (T8888)", laserSettings: [{ use: "silkscreen on FR4" }] }] } });
  });

  it("lists in-stock tools for a material with Makera's data for it", async () => {
    const { tools } = inventory();
    tools.add({ catalogId: "c-flat2", count: 3 }, "ui");
    tools.add({ catalogId: "c-flat25m", count: 2 }, "ui");
    const out6 = tools.add({ catalogId: "c-flat6m", count: 1 }, "ui");
    tools.update(out6.id, { count: 0 }, "ui");
    const r = await call(tools, "cutting_tools_list", { material: "6061" });
    expect(r.ok).toBe(true);
    const res = (r as { result: { tools: { name: string; cuttingData: { material: string; feed: number }[] }[]; out: string[]; material: object } }).result;
    expect(res.tools.map((t) => t.name)).toEqual(["3.175*2.5*12mm Flat End(Metal)"]);
    expect(res.tools[0]!.cuttingData).toEqual([expect.objectContaining({ material: "6061 Aluminum", feed: 450 })]);
    expect(res.out).toEqual(["6*17mm Flat End(Metal)"]);
    expect(res.material).toEqual({ group: "aluminum", name: "6061 Aluminum" });
    const all = (await call(tools, "cutting_tools_list", { inStockOnly: false })) as { ok: true; result: { tools: unknown[] } };
    expect(all.result.tools).toHaveLength(3);
    expect(await call(tools, "cutting_tools_list", { material: "unobtainium" })).toMatchObject({ ok: false, error: expect.stringMatching(/Unknown material/) });
  });

  it("searches the catalog with what Will has, gives cutting data, adds and changes counts but can't delete", async () => {
    const { tools } = inventory();
    tools.add({ catalogId: "c-flat2", count: 3 }, "ui");
    const s = (await call(tools, "cutting_catalog_search", { q: "flat", metal: false })) as { ok: true; result: { cutters: { name: string; have: number }[] } };
    expect(s.result.cutters.map((c) => [c.name, c.have])).toEqual([
      ["3.175*2*12mm Flat End", 3],
      ["6*22mm Flat End", 0],
    ]);
    const d = (await call(tools, "cutting_data", { catalogId: "c-flat25m", material: "copper" })) as { ok: true; result: { data: { material: string }[] } };
    expect(d.result.data.map((x) => x.material)).toEqual(["Brass"]);
    const added = (await call(tools, "cutting_tool_add", { catalogId: "c-ball1", count: 2 })) as { ok: true; result: { id: string; count: number } };
    expect(added.result.count).toBe(2);
    expect(await call(tools, "cutting_tool_add", { name: "x" })).toMatchObject({ ok: false });
    const upd = (await call(tools, "cutting_tool_update", { toolId: added.result.id, count: 1 })) as { ok: true; result: { count: number } };
    expect(upd.result.count).toBe(1);
    expect(copilotCuttingTools(tools).map((t) => t.name)).not.toContain("cutting_tool_remove");
    expect(mcpCuttingTools(tools).map((t) => t.name)).toEqual(["cutting_tools_list", "cutting_catalog_search", "cutting_data"]);
  });
});

describe("tools named in G-code headers", () => {
  it("land in a library file's stats, and older files get them filled in", () => {
    const text = ";@MKR|TOOL|number=1|id=112131605017|name=6*17mm Flat End(Metal)|type=Flat End|diameter=6\nG0 X0\n";
    expect(analyzeGcode(text)?.headerTools).toEqual([{ number: 1, diameter: 6, type: "flat", name: "6*17mm Flat End(Metal)", makeraId: "112131605017", cornerRadius: undefined }]);
    const store = new Store(":memory:");
    cleanups.push(() => store.close());
    const dir = mkdtempSync(join(tmpdir(), "mc-lib-"));
    // a file added before header tools existed: stats without headerTools
    new Library(store.db, dir, () => undefined);
    writeFileSync(join(dir, "old"), "; T2 D5 CR2.5 5mm ball\nG0 X0\n");
    store.db.prepare("INSERT INTO files (id, name, size, md5, added_at, stats) VALUES ('old', 'old.nc', 10, 'x', 1, ?)").run(JSON.stringify({ lines: 2, bounds: undefined, estimatedSec: 0, tools: [2], wcs: [], spindleMax: 0, warnings: 0, errors: 0 }));
    const lib = new Library(store.db, dir, () => undefined);
    expect(lib.get("old")?.stats?.headerTools).toEqual([{ number: 2, diameter: 5, type: "ball", name: "T2 D5 CR2.5 5mm ball", makeraId: undefined, cornerRadius: 2.5 }]);
  });
});
