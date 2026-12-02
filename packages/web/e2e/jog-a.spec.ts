import { expect, test, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * A-axis jog in the Instrument pane: shown in 4th-axis mode (here forced with the bed's
 * "4th axis" chip setting), hidden otherwise; a press turns the rotary by the chosen step.
 */

const OUT = fileURLToPath(new URL("../test-results/", import.meta.url));
mkdirSync(OUT, { recursive: true });
const base = (): string => {
  const u = process.env["E2E_BASE_URL"];
  if (!u) throw new Error("E2E_BASE_URL not set (global setup failed?)");
  return u;
};

async function open(page: Page, ui: Record<string, unknown>): Promise<void> {
  await page.addInitScript((v) => {
    try {
      localStorage.setItem("z1.ui.v1", JSON.stringify(v));
    } catch {
      /* ignore */
    }
  }, { theme: "dark", preset: "operate", ...ui });
  await page.goto(base());
  await expect(page.locator(".live-pill")).toContainText(/Live/, { timeout: 20000 });
}

async function machineA(): Promise<number> {
  const m = (await (await fetch(`${base()}/api/machine`)).json()) as { status?: { mpos?: { a?: number } } };
  return m.status?.mpos?.a ?? NaN;
}

test("A jog: hidden without the 4th axis, turns the rotary by the chosen step with it", async ({ page }) => {
  await open(page, { rotaryManual: false });
  await expect(page.getByRole("group", { name: "Jog pad. Arrow keys jog X and Y, Page Up and Page Down jog Z." })).toBeVisible();
  await expect(page.getByRole("group", { name: "A axis (rotary)" })).toHaveCount(0);
  if ((await machineA()) === 0) await expect(page.locator(".dro-row .ax", { hasText: /^A$/ })).toHaveCount(0); // A at 0° and no 4th axis: hidden

  await open(page, { rotaryManual: true });
  const row = page.getByRole("group", { name: "A axis (rotary)" });
  await expect(row).toBeVisible();
  await expect(page.locator(".dro-row .ax", { hasText: /^A$/ })).toBeVisible(); // the A readout shows too, even at 0°
  await page.getByRole("group", { name: "Step size (mm)" }).getByRole("button", { name: "1", exact: true }).click(); // not Cont
  await row.getByRole("button", { name: "15°" }).click();
  const a0 = await machineA();
  await row.getByRole("button", { name: "Jog A+" }).click();
  await expect.poll(machineA, { timeout: 10000 }).toBeCloseTo(a0 + 15, 2);
  await row.getByRole("button", { name: "Jog A−" }).click();
  await expect.poll(machineA, { timeout: 10000 }).toBeCloseTo(a0, 2);
  await page.locator(".jogpad").scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${OUT}jog-a-dark.png` });
});
