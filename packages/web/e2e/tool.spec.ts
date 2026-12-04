import { expect, test, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * The Tool menu (Instrument pane's Tool cell) on the e2e stack: change to a tool by number, the
 * machine waits in Tool, the banner and state band say so, Continue (M490.2) ends the wait and the
 * new tool shows. Then the probes as quick picks, in the light theme. Puts T1 back at the end.
 */

const OUT = fileURLToPath(new URL("../test-results/", import.meta.url));
mkdirSync(OUT, { recursive: true });
const base = (): string => {
  const u = process.env["E2E_BASE_URL"];
  if (!u) throw new Error("E2E_BASE_URL not set (global setup failed?)");
  return u;
};

async function wsSend(msgs: object[], gapMs = 400): Promise<void> {
  const ws = new WebSocket(`${base().replace("http", "ws")}/ws`);
  await new Promise<void>((res, rej) => {
    ws.onopen = () => res();
    ws.onerror = () => rej(new Error("ws error"));
  });
  for (const m of msgs) {
    ws.send(JSON.stringify(m));
    await new Promise((r) => setTimeout(r, gapMs));
  }
  ws.close();
}

async function open(page: Page, theme: "dark" | "light"): Promise<void> {
  await page.addInitScript((v) => {
    try {
      localStorage.setItem("z1.ui.v1", JSON.stringify(v));
    } catch {
      /* ignore */
    }
  }, { theme });
  await page.goto(base());
  await expect(page.locator(".live-pill")).toContainText(/Live/, { timeout: 20000 });
}

const toolButton = (page: Page) => page.getByRole("button", { name: /^Tool: / });

test.describe.serial("Tool menu", () => {
  test.beforeAll(async () => {
    await wsSend([{ type: "home" }], 1500);
  });

  test.afterAll(async () => {
    // back to T1 (other specs don't care, but keep the stack predictable)
    await wsSend([{ type: "toolChange", tool: 1 }, { type: "toolContinue" }], 800);
  });

  test("change to T3 by number, wait, Continue from the banner (dark)", async ({ page }) => {
    await open(page, "dark");
    await expect(toolButton(page)).toContainText("T1");
    await toolButton(page).click();
    const menu = page.getByRole("dialog", { name: "Tool" });
    await expect(menu).toContainText("In the spindle");
    await expect(menu.getByRole("button", { name: "Wired probe" })).toBeVisible();
    await expect(menu.getByRole("button", { name: "3D probe" })).toBeVisible();
    await menu.getByRole("textbox", { name: "Other tool number" }).fill("3");
    await expect(menu).toContainText("Put T3 in the spindle, then press Continue");
    await page.waitForTimeout(300); // popover fade-in
    await page.screenshot({ path: `${OUT}tool-menu-dark.png` });
    await menu.getByRole("button", { name: "Change to T3" }).click();

    // the machine waits: state band, banner and the menu all say so
    await expect(page.locator(".stateband")).toContainText("TOOL CHANGE", { timeout: 10000 });
    await expect(page.locator(".stateband")).toContainText("waiting for T3");
    const banner = page.getByRole("region", { name: "Now bar" });
    await expect(banner).toContainText("Put T3 in the spindle, then press Continue.");
    await expect(banner).toContainText("Manual tool change (M6)");
    await expect(menu).toContainText("The machine is waiting for T3.");
    await page.waitForTimeout(300); // popover fade-in
    await page.screenshot({ path: `${OUT}tool-waiting-dark.png` });
    await toolButton(page).click(); // close the menu (Escape would also feed-hold)
    await banner.getByRole("button", { name: "Continue" }).click();

    await expect(toolButton(page)).toContainText("T3", { timeout: 10000 });
    await expect(page.locator(".stateband")).not.toContainText("TOOL CHANGE");
    await expect(page.getByRole("region", { name: "Now bar" }).getByText("Put T3")).toHaveCount(0);

    // T3 is in now: its pick is refused, measuring it is offered
    await toolButton(page).click();
    await menu.getByRole("textbox", { name: "Other tool number" }).fill("3");
    await expect(menu).toContainText("already in the spindle");
    await expect(menu.getByRole("button", { name: "Change to T3" })).toBeDisabled();
    await expect(menu.getByRole("button", { name: /Measure T3 again/ })).toBeEnabled();
  });

  test("probes as quick picks (light)", async ({ page }) => {
    await open(page, "light");
    await toolButton(page).click();
    const menu = page.getByRole("dialog", { name: "Tool" });
    await menu.getByRole("button", { name: "3D probe" }).click();
    await expect(menu).toContainText("charge it and switch it on");
    await expect(menu.getByRole("button", { name: "Change to 3D probe (T9999)" })).toBeEnabled();
    await page.waitForTimeout(300); // popover fade-in
    await page.screenshot({ path: `${OUT}tool-menu-3d-light.png` });
    await menu.getByRole("button", { name: "Wired probe" }).click();
    await expect(menu).toContainText("Plug in its cable first");
    await menu.getByRole("button", { name: "Cancel" }).click();
    await expect(menu.getByRole("button", { name: /^Change to/ })).toHaveCount(0);
  });
});
