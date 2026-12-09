import { expect, test, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * Running steps your way on the e2e stack's demo Part (menorah insert): "Run" on a step in Steps
 * starts a short run of just that step; on the run board any cell can be started, out of order,
 * after its warnings. The setup-by-setup order is the default with two setups.
 */

const OUT = fileURLToPath(new URL("../test-results/", import.meta.url));
mkdirSync(OUT, { recursive: true });
const base = (): string => {
  const u = process.env["E2E_BASE_URL"];
  if (!u) throw new Error("E2E_BASE_URL not set (global setup failed?)");
  return u;
};

async function wsSend(msgs: object[]): Promise<void> {
  const ws = new WebSocket(`${base().replace("http", "ws")}/ws`);
  await new Promise<void>((res, rej) => {
    ws.onopen = () => res();
    ws.onerror = () => rej(new Error("ws error"));
  });
  for (const m of msgs) ws.send(JSON.stringify(m));
  await new Promise((r) => setTimeout(r, 400));
  ws.close();
}

async function demoId(): Promise<string> {
  const parts = (await (await fetch(`${base()}/api/parts`)).json()) as { id: string; slug: string }[];
  const demo = parts.find((p) => p.slug === "menorah-insert");
  if (!demo) throw new Error("demo part not seeded");
  return demo.id;
}

interface RunRow {
  id: string;
  name: string;
  partId: string;
  status: string;
  cursor: { piece: number; opId: string } | undefined;
}
const runs = async (): Promise<RunRow[]> => (await (await fetch(`${base()}/api/runs`)).json()) as RunRow[];

async function abortOpen(partId: string): Promise<void> {
  const open = (await runs()).filter((r) => r.partId === partId && ["draft", "active", "paused"].includes(r.status));
  if (open.length) await wsSend(open.map((r) => ({ type: "runAbort", runId: r.id })));
}

async function open(page: Page): Promise<void> {
  await page.addInitScript(() => {
    try {
      localStorage.setItem("z1.ui.v1", JSON.stringify({ theme: "dark", layout: { wi: 330, wr: 640, rc: 0.36, peekInstrument: true, peekCopilot: false, peekOther: false, tab: "journal" } }));
    } catch {
      /* ignore */
    }
  });
  await page.goto(base());
  await expect(page.locator(".live-pill")).toContainText(/Live/, { timeout: 20000 });
}

async function palette(page: Page, text: string): Promise<void> {
  await page.keyboard.press("ControlOrMeta+k");
  await page.locator(".palette input").fill(text);
  await page.keyboard.press("Enter");
}

async function openPartView(page: Page): Promise<ReturnType<Page["locator"]>> {
  const pv = page.locator(".pv").first();
  for (let i = 0; i < 3; i++) {
    await palette(page, "Open Part");
    await palette(page, "Focus Panels");
    if (await pv.isVisible().catch(() => false)) break;
    await page.waitForTimeout(500);
  }
  await expect(pv).toBeVisible();
  return pv;
}

const section = (page: Page, name: "Steps" | "Runs") => page.getByRole("tablist", { name: "Part sections" }).getByRole("tab", { name: new RegExp(`^${name}`) }).click();

test.describe.serial("Running steps your way", () => {
  let id = "";
  test.beforeAll(async () => {
    id = await demoId();
    await abortOpen(id);
    await wsSend([{ type: "partOpen", partId: id }]);
  });
  test.afterAll(async () => {
    await abortOpen(id);
    await wsSend([{ type: "partOpen", partId: undefined }]);
  });

  test("Run on a step with no open run starts a short run of just that step", async ({ page }) => {
    await open(page);
    const pv = await openPartView(page);
    await section(page, "Steps");
    await expect(pv.getByRole("button", { name: "▶ Run setup" }).first()).toBeVisible();
    await pv.getByRole("button", { name: /^Run step Op 20:/ }).click();
    const pop = page.getByRole("dialog", { name: /^Run / });
    await expect(pop).toContainText("No run is open. Start a short run with only this step (Op 20");
    await page.waitForTimeout(300);
    await page.screenshot({ path: `${OUT}run-step-short-dark.png` });
    await pop.getByRole("button", { name: "Start a short run" }).click();
    await expect.poll(async () => (await runs()).find((r) => r.partId === id && r.status === "active")?.name, { timeout: 10000 }).toMatch(/^Menorah insert: Op 20 /);
    // the short run's only step is waiting for its checklist
    await expect(page.locator(".pv").first()).toContainText(/Chuck/, { timeout: 10000 });
  });

  test("on the run board, any cell can start: warnings first, then the run goes back to its order", async ({ page }) => {
    await abortOpen(id);
    await wsSend([{ type: "runCreate", processId: `${id}:main`, quantity: 2, order: "setup_major", name: "e2e any order", start: true }]);
    await expect.poll(async () => (await runs()).find((r) => r.name === "e2e any order")?.cursor, { timeout: 10000 }).toEqual({ piece: 1, opId: "op10" });
    await open(page);
    const pv = await openPartView(page);
    await section(page, "Runs");
    // piece 2's "Chuck the bar" (op20), out of order
    const row = pv.locator(".rn-grid tbody tr", { hasText: "#2" });
    await row.locator("td").nth(2).click();
    const starter = pv.locator(".rh-starter");
    await expect(starter).toContainText("Piece 2 · Op 20");
    await expect(starter).toContainText("It isn't the run's next step");
    await expect(starter).toContainText("Earlier steps on piece 2 aren't done: Op 10");
    await page.waitForTimeout(200);
    await page.screenshot({ path: `${OUT}run-board-any-cell-dark.png` });
    await starter.getByRole("button", { name: "Go to this step anyway" }).click();
    await expect.poll(async () => (await runs()).find((r) => r.name === "e2e any order")?.cursor, { timeout: 10000 }).toEqual({ piece: 2, opId: "op20" });
  });

  test("a new run of a Part with two setups defaults to setup by setup", async ({ page }) => {
    await abortOpen(id);
    await open(page);
    const pv = await openPartView(page);
    await section(page, "Runs");
    await pv.getByRole("button", { name: /New run/ }).first().click();
    await expect(pv.getByRole("combobox", { name: "Order" })).toHaveValue("setup_major");
  });

  test("an old run's request can be ended from the Now bar, with no Part open, and Parts stays reachable", async ({ page }) => {
    await abortOpen(id);
    await wsSend([
      { type: "runCreate", processId: `${id}:main`, quantity: 1, order: "setup_major", name: "e2e left open", start: true },
      { type: "partOpen", partId: undefined },
    ]);
    await expect.poll(async () => (await runs()).find((r) => r.name === "e2e left open")?.cursor, { timeout: 10000 }).toEqual({ piece: 1, opId: "op10" });
    await open(page);
    const bar = page.getByRole("region", { name: "Now bar" });
    await expect(bar).toContainText("Piece 1: start Op 10");
    await expect(bar).toContainText("e2e left open");
    await expect(bar.getByRole("button", { name: "Parts" })).toBeVisible();
    // "Open Part" switches to the run's Part when none is open
    await bar.getByRole("button", { name: "Open Part" }).click();
    await expect(page.locator(".pv").first()).toBeVisible({ timeout: 10000 });
    await wsSend([{ type: "partOpen", partId: undefined }]);
    await bar.getByRole("button", { name: "End run…" }).click();
    await bar.getByRole("button", { name: "Yes" }).click();
    await expect.poll(async () => (await runs()).find((r) => r.name === "e2e left open")?.status, { timeout: 10000 }).toBe("aborted");
    await expect(bar).not.toContainText("Piece 1: start Op 10");
  });
});
