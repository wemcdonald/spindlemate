import { expect, test, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * Phone sizes: nothing runs off the right edge, with the Now bar closed or opened. Runs after
 * part.spec (alphabetical), which wants the demo Part to have no runs yet.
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

/** Leave the shared stack as the other specs expect it: no open run of ours, no Part open. */
test.afterEach(async () => {
  const runs = (await (await fetch(`${base()}/api/runs`)).json()) as { id: string; name: string; status: string }[];
  const ours = runs.filter((r) => r.name.startsWith("e2e phone") && ["draft", "active", "paused"].includes(r.status));
  await wsSend([...ours.map((r) => ({ type: "runAbort", runId: r.id })), { type: "partOpen", partId: undefined }]);
});

/** Elements wider than the viewport, or running past its right edge. */
async function overflowing(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const w = document.documentElement.clientWidth;
    const out: string[] = [];
    for (const el of Array.from(document.querySelectorAll<HTMLElement>("body *"))) {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      const style = getComputedStyle(el);
      if (style.visibility === "hidden" || style.position === "fixed" && r.left >= w) continue;
      // ignore what a scrolling ancestor clips on purpose
      let clipped = false;
      for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
        const ps = getComputedStyle(p);
        if (/(auto|scroll)/.test(ps.overflowX) && p.getBoundingClientRect().right <= w + 1) {
          clipped = true;
          break;
        }
      }
      if (clipped) continue;
      if (r.right > w + 1) out.push(`${el.tagName.toLowerCase()}.${String(el.className).split(" ").join(".")} right=${Math.round(r.right)}`);
    }
    return out.slice(0, 15);
  });
}

for (const size of [
  { name: "portrait", width: 430, height: 932 },
  { name: "narrow", width: 375, height: 667 },
  { name: "landscape", width: 932, height: 430 },
]) {
  test(`phone ${size.name}: a run waiting in the Now bar fits the screen`, async ({ browser }) => {
    const id = await demoId();
    await wsSend([
      { type: "runCreate", processId: `${id}:main`, quantity: 1, order: "setup_major", name: "e2e phone with a long run name that has to fit", start: true },
      { type: "partOpen", partId: id },
    ]);
    const ctx = await browser.newContext({ viewport: { width: size.width, height: size.height }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 });
    const page = await ctx.newPage();
    await page.goto(base());
    const landscape = size.width > size.height;
    await expect(page.locator(landscape ? ".mnav.rail .stateband" : ".nowbar.phone .stateband")).toContainText(/IDLE/, { timeout: 20000 });
    await page.waitForTimeout(1000);
    // one line on top (no separate top bar); STOP in it, or at the foot of the rail on its side
    await expect(page.locator("header.top")).toHaveCount(0);
    await expect(page.locator(landscape ? ".mnav.rail .stop" : ".nowbar.phone .stop")).toBeVisible();
    await page.screenshot({ path: `${OUT}/phone-${size.name}.png` });
    expect(await overflowing(page)).toEqual([]);
    const tab = (name: string) => page.getByRole("navigation", { name: "Sections" }).getByRole("button", { name, exact: true });
    if (!landscape) {
      // the tabs slide away while the page scrolls down, and come back scrolling up
      const body = page.locator(".phone-main .instrument-body");
      await body.evaluate((el) => el.scrollBy(0, 300));
      await expect(page.locator(".app.tabs-hidden")).toHaveCount(1);
      await page.waitForTimeout(100);
      await body.evaluate((el) => el.scrollBy(0, -100));
      await expect(page.locator(".app.tabs-hidden")).toHaveCount(0);
    }
    // the opened sheet: details, the Part and its steps, everything else waiting
    await page.locator(".nb-line").click();
    await expect(page.locator(".nb-sheet")).toBeVisible();
    await page.screenshot({ path: `${OUT}/phone-${size.name}-open.png` });
    expect(await overflowing(page)).toEqual([]);
    await page.locator(".nb-line").click();
    await tab("Copilot").click();
    await expect(page.getByRole("textbox", { name: "Message the copilot" })).toBeVisible();
    await page.screenshot({ path: `${OUT}/phone-${size.name}-copilot.png` });
    expect(await overflowing(page)).toEqual([]);
    // the ⋯ menu holds the rest of the top bar
    await page.getByRole("button", { name: "Machine, search and settings" }).click();
    await expect(page.getByRole("button", { name: "Search and commands" })).toBeVisible();
    await page.waitForTimeout(400);
    await page.screenshot({ path: `${OUT}/phone-${size.name}-menu.png` });
    await ctx.close();
  });
}
