import { expect, test, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { CuttingTool } from "@spindlemate/protocol";

/**
 * Will's cutting tools: the Tools tab and Settings → Cutting tools, adding from Makera's catalog
 * (the e2e stack's made-up stand-in for Studio's library) or by hand, and files whose header
 * names a tool he has none of warn before Run.
 */

const OUT = fileURLToPath(new URL("../test-results/", import.meta.url));
mkdirSync(OUT, { recursive: true });
const base = (): string => {
  const u = process.env["E2E_BASE_URL"];
  if (!u) throw new Error("E2E_BASE_URL not set (global setup failed?)");
  return u;
};

const list = async (): Promise<CuttingTool[]> => (await (await fetch(`${base()}/api/cutting-tools`)).json()) as CuttingTool[];

async function clear(): Promise<void> {
  for (const t of await list()) await fetch(`${base()}/api/cutting-tools/${t.id}`, { method: "DELETE" });
}

async function open(page: Page): Promise<void> {
  await page.addInitScript(() => {
    try {
      localStorage.setItem("z1.ui.v1", JSON.stringify({ theme: "dark", layout: { wi: 330, wr: 640, rc: 0.36, peekInstrument: false, peekCopilot: true, peekOther: false, tab: "tools" } }));
    } catch {
      /* ignore */
    }
  });
  await page.goto(base());
  await expect(page.locator(".live-pill")).toContainText(/Live/, { timeout: 20000 });
}

const HEADER_FILE = `; T1 D2 2mm flat 2FL
; T2 D6 CR3 6mm ball
G21 G90 G54
T1 M6
G0 Z5
G0 X0 Y0
G1 Z-1 F300
G1 X20 F800
G0 Z5
M30
`;

test.describe.serial("Cutting tools", () => {
  test.beforeAll(clear);
  test.afterAll(async () => {
    await clear();
    const files = (await (await fetch(`${base()}/api/files`)).json()) as { id: string; name: string }[];
    const id = files.find((f) => f.name === "tools-e2e.nc")?.id;
    if (id) {
      const ws = new WebSocket(`${base().replace("http", "ws")}/ws`);
      await new Promise<void>((res) => (ws.onopen = () => res()));
      ws.send(JSON.stringify({ type: "deleteLibraryFile", id }));
      await new Promise((r) => setTimeout(r, 300));
      ws.close();
    }
  });

  test("the Tools tab: add a cutter from Makera's catalog with its cutting data, then change the count", async ({ page }) => {
    await open(page);
    const tab = page.getByRole("tab", { name: /^Tools/ });
    await tab.click();
    await expect(page.getByText("No tools listed yet.")).toBeVisible();
    await page.getByRole("button", { name: "+ Add", exact: true }).click();
    const dlg = page.getByRole("dialog", { name: "Add from Makera's catalog" });
    await expect(dlg).toContainText("8 cutters · from Makera Studio");
    await dlg.getByRole("searchbox", { name: "Find a cutter" }).fill("flat");
    await dlg.getByText("3.175*2*12mm Flat End", { exact: true }).click();
    const data = dlg.getByRole("table", { name: "Makera's cutting data" });
    await expect(data).toContainText("Delrin");
    await expect(data).toContainText("900");
    await page.waitForTimeout(200);
    await page.screenshot({ path: `${OUT}tools-catalog-dark.png` });
    await dlg.getByRole("button", { name: "One more: How many to add" }).click();
    await dlg.getByRole("button", { name: "Add to my tools" }).click();
    await expect(dlg).toBeHidden();
    await expect.poll(async () => (await list()).map((t) => [t.name, t.count])).toEqual([["3.175*2*12mm Flat End", 2]]);
    const row = page.getByRole("row", { name: /3\.175\*2\*12mm Flat End/ });
    await expect(row).toContainText("Ø2");
    await row.getByRole("button", { name: "One fewer: 3.175*2*12mm Flat End" }).click();
    await row.getByRole("button", { name: "One fewer: 3.175*2*12mm Flat End" }).click();
    await expect.poll(async () => (await list())[0]?.count).toBe(0);
    await expect(tab).toContainText("1 out");
    await page.screenshot({ path: `${OUT}tools-tab-dark.png` });
  });

  test("Settings → Cutting tools: a custom tool, and the wide list", async ({ page }) => {
    await open(page);
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    const settings = page.getByRole("main", { name: "Settings" });
    await settings.getByRole("navigation", { name: "Settings sections" }).getByRole("button", { name: /Cutting tools/ }).click();
    await expect(settings.getByRole("heading", { name: "Cutting tools", level: 1 })).toBeVisible();
    await settings.getByRole("button", { name: "+ Custom tool" }).click();
    const dlg = page.getByRole("dialog", { name: "Add a custom tool" });
    await dlg.getByLabel("Name").fill("6mm flat 3FL alu");
    await dlg.getByLabel("Cutting Ø (mm)").fill("6");
    await dlg.getByLabel("Aluminum").check();
    await dlg.getByRole("button", { name: "Add flat end" }).click();
    await expect(dlg).toBeHidden();
    await expect(settings.getByRole("row", { name: /6mm flat 3FL alu/ })).toContainText("Aluminum");
    await expect.poll(async () => (await list()).find((t) => t.source === "custom")).toMatchObject({ name: "6mm flat 3FL alu", type: "flat", diameter: 6, materials: ["aluminum"], count: 1 });
    await page.waitForTimeout(200);
    await page.screenshot({ path: `${OUT}settings-cutting-tools-dark.png` });
  });

  test("the laser: add it from the picker, record a setting that worked, and save it", async ({ page }) => {
    await open(page);
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    const settings = page.getByRole("main", { name: "Settings" });
    await settings.getByRole("navigation", { name: "Settings sections" }).getByRole("button", { name: /Cutting tools/ }).click();
    await settings.getByRole("button", { name: "+ Add from Makera's catalog" }).click();
    const dlg = page.getByRole("dialog", { name: "Add from Makera's catalog" });
    await dlg.getByRole("searchbox", { name: "Find a cutter" }).fill("laser");
    await dlg.getByRole("row", { name: /Makera laser module \(T8888\)/ }).click();
    await expect(dlg).toContainText("Makera Studio's cutter library doesn't list it");
    await dlg.getByRole("button", { name: "Add to my tools" }).click();
    await expect(dlg).toBeHidden();
    const box = settings.getByLabel("Laser settings for Makera laser module (T8888)");
    await box.getByRole("button", { name: "+ Add setting" }).click();
    await box.getByLabel("What it's for").fill("silkscreen on FR4");
    await box.getByLabel("Power %").fill("130");
    await expect(box.getByRole("button", { name: "Save settings" })).toBeDisabled();
    await expect(box).toContainText("Power is a percentage from 1 to 100");
    await box.getByLabel("Power %").fill("30");
    await box.getByLabel("Feed mm/min").fill("1000");
    await box.getByRole("button", { name: "Save settings" }).click();
    await expect.poll(async () => (await list()).find((t) => t.type === "laser")?.laser).toEqual([{ material: "pcb", use: "silkscreen on FR4", power: 30, feed: 1000, passes: 1 }]);
    await expect(box.getByRole("button", { name: "Save settings" })).toBeHidden();
    await page.waitForTimeout(200);
    await page.screenshot({ path: `${OUT}settings-laser-dark.png` });
  });

  test("a file whose header names a tool Will has none of shows it, and Run asks first", async ({ page }) => {
    const up = await fetch(`${base()}/api/files`, { method: "POST", headers: { "content-type": "application/octet-stream", "x-filename": "tools-e2e.nc" }, body: HEADER_FILE });
    expect(up.ok).toBeTruthy();
    // T1 (Ø2 flat) is out (count 0); add one back so only T2 is missing
    const flat = (await list()).find((t) => t.name === "3.175*2*12mm Flat End")!;
    await fetch(`${base()}/api/cutting-tools/${flat.id}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ count: 1 }) });
    await open(page);
    await page.keyboard.press("ControlOrMeta+k");
    await page.locator(".palette input").fill("show on bed tools-e2e");
    await page.keyboard.press("Enter");
    const bar = page.getByRole("region", { name: "Now bar" });
    await expect(bar).toContainText("tools-e2e.nc");
    await expect(bar).toContainText("T1 Ø2 flat end · have 1");
    await expect(bar).toContainText("T2 Ø6 ball nose · none in your tools");
    await bar.getByRole("button", { name: /^Run/ }).click();
    await expect(bar.getByText("Needs T2 Ø6 ball nose, and your tools have none. Run anyway?")).toBeVisible();
    await bar.screenshot({ path: `${OUT}tools-run-missing-dark.png` });
    await bar.getByRole("button", { name: "Cancel" }).click();
    // the Files list sums it up
    await page.getByRole("tab", { name: "Files" }).click();
    await expect(page.locator(".fileitem", { hasText: "tools-e2e.nc" })).toContainText("T2 Ø6 ball nose not in your tools");
  });
});
