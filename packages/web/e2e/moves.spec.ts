import { expect, test, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * Jog panel extras on the e2e stack: "Move by" a typed amount (X +55 style, with the travel limit
 * shown) and "Go to" (Studio's quick moves). Codes are shown as small details next to human names.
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

async function open(page: Page): Promise<void> {
  await page.addInitScript(() => {
    try {
      localStorage.setItem("z1.ui.v1", JSON.stringify({ theme: "dark" }));
    } catch {
      /* ignore */
    }
  });
  await page.goto(base());
  await expect(page.locator(".live-pill")).toContainText(/Live/, { timeout: 20000 });
}

const machineX = async (page: Page): Promise<number> => {
  const r = await page.request.get(`${base()}/api/machine`);
  const j = (await r.json()) as { status?: { mpos: { x: number } } };
  return j.status?.mpos.x ?? NaN;
};

test("the readout's work origin picker names slots and switches them", async ({ page }) => {
  await open(page);
  const btn = page.getByRole("button", { name: /^Work origin: / });
  await expect(btn).toContainText("Work origin");
  await expect(btn.locator("code")).toHaveText(/^G5[4-9]/);
  await btn.click();
  const list = page.getByRole("dialog", { name: "Work origin" });
  await expect(list.getByRole("button", { name: /^Work origin 1/ })).toBeVisible();
  await expect(list.getByRole("button", { name: /^Work origin 6/ })).toBeVisible();
  await expect(list).toContainText("Show 3 more");
  await page.waitForTimeout(300); // popover fade-in
  await page.screenshot({ path: `${OUT}work-origin-picker-dark.png` });
  const startedOn = (await btn.locator("code").textContent()) ?? "G54";
  const other = startedOn === "G56" ? "G57" : "G56";
  await list.getByRole("button", { name: new RegExp(`^Work origin ${other === "G56" ? 3 : 4}`) }).click();
  await expect(btn.locator("code")).toHaveText(other, { timeout: 10000 });
  // back to where it was, for the other specs
  await btn.click();
  await page.getByRole("dialog", { name: "Work origin" }).getByRole("button", { name: new RegExp(`^Work origin ${["G54", "G55", "G56", "G57", "G58", "G59"].indexOf(startedOn) + 1}\\b`) }).click();
  await expect(btn.locator("code")).toHaveText(startedOn, { timeout: 10000 });
});

test.describe.serial("Move by and Go to", () => {
  test.beforeAll(async () => {
    await wsSend([{ type: "home" }], 1500);
  });

  test("Go to lists human names with the codes as details, and raises Z", async ({ page }) => {
    await open(page);
    await page.getByRole("button", { name: /^Go to/ }).first().click();
    const menu = page.getByRole("dialog", { name: "Go to" });
    await expect(menu).toContainText("Z goes up to the top first");
    const home = menu.getByRole("button", { name: /^Work origin/ });
    await expect(home).toContainText("X0 Y0 of the active work origin");
    await expect(home.locator("code")).toHaveText("M496.2");
    // a work X/Y off the machine is refused before sending
    await menu.getByRole("textbox", { name: "Work X" }).fill("900");
    await menu.getByRole("textbox", { name: "Work Y" }).fill("0");
    await expect(menu).toContainText("outside the machine's travel");
    await expect(menu.getByRole("button", { name: "Go", exact: true })).toBeDisabled();
    await page.waitForTimeout(300); // popover fade-in
    await page.screenshot({ path: `${OUT}goto-menu-dark.png` });
    await menu.getByRole("button", { name: /Raise Z to the top/ }).click();
    await expect(menu).toHaveCount(0);
    await expect.poll(async () => {
      const r = await page.request.get(`${base()}/api/machine`);
      return ((await r.json()) as { status?: { mpos: { z: number } } }).status?.mpos.z;
    }, { timeout: 15000 }).toBe(-1);
  });

  test("Move by X +55 moves exactly 55 mm; past the limit it says how far it will go", async ({ page }) => {
    await open(page);
    // wait for any earlier move to finish
    await expect(page.locator(".stateband")).toContainText("IDLE", { timeout: 30000 });
    const form = page.getByRole("form", { name: "Move by an amount" });
    await form.getByRole("button", { name: "X", exact: true }).click();
    const amount = form.getByRole("textbox", { name: /Distance to move X/ });
    await amount.fill("-5000");
    await expect(form).toContainText("to the travel limit, so it moves that far");
    await amount.fill("-55");
    await expect(form.getByRole("button", { name: /^Move X -55\.000/ })).toBeEnabled();
    const before = await machineX(page);
    await form.getByRole("button", { name: /^Move X/ }).click();
    await expect.poll(async () => Math.round((await machineX(page)) * 1000) / 1000, { timeout: 15000 }).toBe(Math.round((before - 55) * 1000) / 1000);
    await expect(amount).toHaveValue("");
  });
});

test.describe("touch screens", () => {
  test.use({ hasTouch: true });

  test("Move by has a ± button, since phone decimal keypads have no minus", async ({ page }) => {
    await open(page);
    const form = page.getByRole("form", { name: "Move by an amount" });
    const amount = form.getByRole("textbox", { name: /Distance to move/ });
    const flip = form.getByRole("button", { name: /Flip the sign/ });
    await expect(flip).toBeVisible();
    await amount.fill("12.5");
    await flip.click();
    await expect(amount).toHaveValue("-12.5");
    await expect(form.getByRole("button", { name: /^Move [XYZA] -12\.500/ })).toBeEnabled();
    await flip.click();
    await expect(amount).toHaveValue("12.5");
    await amount.fill("");
  });
});

test("with a mouse, the ± button stays hidden", async ({ page }) => {
  await open(page);
  await expect(page.getByRole("form", { name: "Move by an amount" }).getByRole("button", { name: /Flip the sign/ })).toBeHidden();
});

test("Zero buttons: press twice to set the work origin's axis to 0 here; the Journal offers Undo", async ({ page }) => {
  await open(page);
  const zRead = page.getByRole("button", { name: /^Z work .* Explain$/ });
  const before = (await zRead.textContent())?.trim() ?? "";
  const zero = page.getByRole("button", { name: /^Zero Z: set Work origin \d \(G5[4-9]\) Z to 0 here$/ });
  await expect(zero).toBeEnabled();
  // armed, then it times out without sending anything
  await zero.click();
  const confirm = page.getByRole("button", { name: /^Confirm: set .* Z to 0 here$/ });
  await expect(confirm).toHaveText(/^G5[4-9] Z0\?$/);
  await page.screenshot({ path: `${OUT}dro-zero-armed-dark.png` });
  await expect(confirm).toBeHidden({ timeout: 4000 });
  await expect(zRead).toHaveText(before);
  // armed and confirmed: work Z reads 0 here
  await zero.click();
  await confirm.click();
  await expect(zRead).toHaveText(/^-?0\.000$/, { timeout: 5000 });
  // the Journal records it with Undo (which proposes a restore plan)
  await page.getByRole("tab", { name: "Journal" }).click();
  await expect(page.locator(".ev").filter({ hasText: "G10 L20 P0 Z0" }).getByRole("button", { name: "Undo" }).first()).toBeVisible({ timeout: 5000 });
  // put it back for the other tests (nothing moved, so the old reading is the old offset)
  await wsSend([{ type: "command", line: `G10 L20 P0 Z${before}` }, { type: "command", line: "$#" }]);
  await expect(zRead).toHaveText(before, { timeout: 5000 });
  await expect(page.getByRole("button", { name: /^Zero X and Y: set / })).toBeEnabled();
});

test("Probe panel: the button starts the probe at once, and says so when the safety check refuses it", async ({ page }) => {
  await open(page);
  await page.getByRole("tab", { name: "Probe" }).click();
  await expect(page.getByText("From where the probe is now").first()).toBeVisible();
  const go = page.getByRole("group", { name: "Z probe" }).getByRole("button", { name: "Probe Z", exact: true });
  await expect(go).toBeEnabled();
  await page.screenshot({ path: `${OUT}probe-panel-dark.png` });
  // the e2e machine has T1 in the spindle, not a registered probe: refused, and the reason shows
  await go.click();
  // under the button that was pressed, not only in a notice across the screen
  const why = page.getByRole("group", { name: "Z probe" }).getByRole("group", { name: "Not started" });
  await expect(why).toContainText("the safety check refused it", { timeout: 5000 });
  await expect(why).toContainText("has not registered the probe");
  await expect(go).toBeEnabled();
});
