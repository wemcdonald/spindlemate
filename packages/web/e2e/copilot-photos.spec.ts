import { expect, test, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** Photos in the copilot's message box: picked, pasted, taken with a phone's camera, removed, sent. */

const OUT = fileURLToPath(new URL("../test-results/", import.meta.url));
mkdirSync(OUT, { recursive: true });
const base = process.env["E2E_BASE_URL"] ?? "";

/** A real PNG, drawn in the page. */
async function png(page: Page, w: number, h: number): Promise<Buffer> {
  const b64 = await page.evaluate(
    ([w, h]) => {
      const c = document.createElement("canvas");
      c.width = w!;
      c.height = h!;
      const g = c.getContext("2d")!;
      const grad = g.createLinearGradient(0, 0, w!, h!);
      grad.addColorStop(0, "#c96f2e");
      grad.addColorStop(1, "#2e6fc9");
      g.fillStyle = grad;
      g.fillRect(0, 0, w!, h!);
      return c.toDataURL("image/png").split(",")[1]!;
    },
    [w, h],
  );
  return Buffer.from(b64, "base64");
}

test("desktop: pick, paste, remove and send photos", async ({ page }) => {
  await page.goto(base);
  await expect(page.locator(".live-pill", { hasText: /Live/ })).toBeVisible({ timeout: 20000 });
  const composer = page.locator(".composer");
  const send = composer.getByRole("button", { name: "Send", exact: true });
  await expect(composer.getByRole("button", { name: "Take a photo" })).toBeHidden();
  await expect(send).toBeDisabled();

  const chooser = page.waitForEvent("filechooser");
  await composer.getByRole("button", { name: "Add photos" }).click();
  await (await chooser).setFiles([{ name: "big.png", mimeType: "image/png", buffer: await png(page, 3000, 2000) }]);
  await expect(composer.locator(".photo img")).toHaveCount(1);
  await expect(send).toBeEnabled();

  await page.getByRole("textbox", { name: "Message the copilot" }).evaluate(async (el, b64) => {
    const d = new DataTransfer();
    const blob = await (await fetch(`data:image/png;base64,${b64}`)).blob();
    d.items.add(new File([blob], "image.png", { type: "image/png" }));
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: d, bubbles: true, cancelable: true }));
  }, (await png(page, 400, 300)).toString("base64"));
  await expect(composer.locator(".photo img")).toHaveCount(2);
  await page.locator(".copilot").screenshot({ path: `${OUT}copilot-photos-draft.png`, animations: "disabled" });
  await composer.getByRole("button", { name: "Remove photo 2" }).click();

  // a file that isn't an image says so
  await composer.locator('input[type="file"]').first().setInputFiles([{ name: "notes.png", mimeType: "image/png", buffer: Buffer.from("not an image") }]);
  await expect(composer.getByRole("alert")).toContainText("can't read notes.png");

  await send.click();
  const sent = page.locator(".copilot .msg.u .photo img");
  await expect(sent).toHaveCount(1);
  await expect(composer.locator(".photo")).toHaveCount(0);
  await expect(composer.getByRole("alert")).toHaveCount(0);
  // shrunk, and served by the server
  await expect.poll(() => sent.evaluate((i: HTMLImageElement) => [i.naturalWidth, i.naturalHeight])).toEqual([1568, 1045]);
  await sent.click();
  await expect(page.locator(".copilot .msg.u .photo.big")).toHaveCount(1);
  await page.locator(".copilot").screenshot({ path: `${OUT}copilot-photos-sent.png`, animations: "disabled" });
});

test("phone: the camera button opens the camera, and the box still fits", async ({ browser }) => {
  const ctx = await browser.newContext({ viewport: { width: 375, height: 667 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 });
  const page = await ctx.newPage();
  await page.goto(base);
  await page.getByRole("navigation", { name: "Sections" }).getByRole("button", { name: "Copilot", exact: true }).click({ timeout: 20000 });
  const composer = page.locator(".composer");
  const chooser = page.waitForEvent("filechooser");
  await composer.getByRole("button", { name: "Take a photo" }).click();
  const c = await chooser;
  expect(await c.element().getAttribute("capture")).toBe("environment");
  await c.setFiles([{ name: "image.jpg", mimeType: "image/png", buffer: await png(page, 1200, 1600) }]);
  await expect(composer.locator(".photo img")).toHaveCount(1);
  await page.screenshot({ path: `${OUT}copilot-photos-phone.png` });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  await ctx.close();
});
