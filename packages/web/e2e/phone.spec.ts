import { expect, test, type Browser, type Page } from "@playwright/test";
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
    const grip = page.getByRole("button", { name: /^Show sections/ });
    if (!landscape) {
      // the tabs show when the app opens, then leave a grip; a tap or a swipe up brings them back
      await expect(tab("Copilot")).toBeHidden({ timeout: 6000 });
      await grip.click();
      await expect(tab("Copilot")).toBeVisible();
      await page.waitForTimeout(300);
      await page.screenshot({ path: `${OUT}/phone-${size.name}-tabs.png` });
      await page.locator(".phone-main .instrument-body").click({ position: { x: 4, y: 4 } });
      await expect(tab("Copilot")).toBeHidden();
    }
    // the opened sheet: details, the Part and its steps, everything else waiting
    await page.locator(".nb-line").click();
    await expect(page.locator(".nb-sheet")).toBeVisible();
    await page.screenshot({ path: `${OUT}/phone-${size.name}-open.png` });
    expect(await overflowing(page)).toEqual([]);
    await page.locator(".nb-line").click();
    if (!landscape) await grip.click();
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

/**
 * iPhone Duo in the iOS app: the status bar is a strip down the right side, so iOS keeps 84 px clear
 * there (measured on the outer screen; the opened sizes assume the same strip).
 */
const COVERED = [{ x: -84, y: 0, width: 84, height: 170 }];
async function duo(browser: Browser, width: number, height: number, fold?: object): Promise<Page> {
  const ctx = await browser.newContext({ viewport: { width, height }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 });
  await ctx.addInitScript(
    ([covered, f, w]) => {
      const w1 = window as unknown as Record<string, unknown>;
      w1["spindlemateApp"] = { version: "test" };
      w1["spindlemateScreen"] = { covered: covered.map((r) => ({ ...r, x: r.x + w })), ...(f ? { fold: f } : {}) };
    },
    [COVERED, fold as { x: number; y: number; width: number; height: number } | undefined, width] as const,
  );
  const page = await ctx.newPage();
  const cdp = await ctx.newCDPSession(page);
  await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: { right: 84, bottom: 34 } });
  await page.goto(base());
  await expect(page.locator(".stateband").first()).toContainText(/IDLE/, { timeout: 20000 });
  await page.waitForTimeout(500);
  return page;
}

/** Controls that end up in the strip under the clock, where a tap can't reach them. */
const underClock = (page: Page): Promise<string[]> =>
  page.evaluate(() =>
    Array.from(document.querySelectorAll<HTMLElement>("button, input, select, a, textarea"))
      .filter((el) => el.checkVisibility({ visibilityProperty: true }))
      .filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.right > window.innerWidth - 83 && r.left < window.innerWidth && r.top < 169 && r.bottom > 0;
      })
      .map((el) => el.outerHTML.slice(0, 120)),
  );

/** A finger across the page. */
async function swipe(page: Page, from: number, to: number, y = 0.5): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  const { width, height } = page.viewportSize()!;
  const at = (f: number) => [{ x: Math.round(width * f), y: Math.round(height * y) }];
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: at(from) });
  for (let i = 1; i <= 6; i++) await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: at(from + ((to - from) * i) / 6) });
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
}

test("Bed: swipe to another section from the bed, the XYZ bar and the sides of the 3D view", async ({ browser }) => {
  const page = await duo(browser, 466, 678);
  const section = (m: string) => page.locator(`.phone-main.m-${m}`);
  const openBed = async (view: string) => {
    await page.locator(".mnav.rail").getByRole("button", { name: "Bed", exact: true }).click();
    await page.getByRole("group", { name: "Bed view" }).getByRole("button", { name: view, exact: true }).click();
  };
  for (const view of ["Top", "Front"]) {
    await openBed(view);
    await swipe(page, 0.2, 0.6);
    await expect(section("copilot")).toHaveCount(1);
  }
  // the XYZ bar: a sideways swipe changes section and leaves the jog pad shut
  await openBed("Top");
  const bar = (await page.locator(".sheet-grab").boundingBox())!;
  await swipe(page, 0.6, 0.2, (bar.y + bar.height / 2) / 678);
  await expect(section("more")).toHaveCount(1);
  await openBed("Top");
  await expect(page.getByRole("button", { name: "Show jog pad" })).toHaveAttribute("aria-expanded", "false");
  // 3D: a drag in the middle turns the view, one from the side changes section
  await openBed("3D");
  await expect(page.locator(".bed3d canvas")).toBeVisible();
  const before = await page.locator(".bed3d canvas").screenshot();
  await swipe(page, 0.2, 0.6);
  await expect(section("bed")).toHaveCount(1);
  await page.waitForTimeout(300);
  expect((await page.locator(".bed3d canvas").screenshot()).equals(before)).toBe(false);
  await swipe(page, 0.03, 0.5);
  await expect(section("copilot")).toHaveCount(1);
  await openBed("3D");
  await swipe(page, 0.79, 0.3);
  await expect(section("more")).toHaveCount(1);
  // leave the view as the other specs expect it
  await openBed("Top");
  await page.context().close();
});

for (const size of [
  { name: "closed", width: 466, height: 678 },
  { name: "closed-sideways", width: 678, height: 466 },
  { name: "open-upright", width: 669, height: 951 },
]) {
  test(`iPhone Duo ${size.name}: tabs and STOP in the strip under the clock; swipe between machine and chat`, async ({ browser }) => {
    const page = await duo(browser, size.width, size.height);
    const rail = page.locator(".rail-right .mnav.rail");
    await expect(rail.locator(".stop")).toBeInViewport({ ratio: 1 });
    for (const name of ["Machine", "Copilot", "Bed", "More"]) await expect(rail.getByRole("button", { name, exact: true })).toBeInViewport({ ratio: 1 });
    // nothing in the rail overlaps
    const boxes = await rail.locator("button").evaluateAll((els) => els.map((e) => e.getBoundingClientRect()).map((r) => [r.top, r.bottom] as const));
    for (let i = 1; i < boxes.length; i++) expect(boxes[i]![0]).toBeGreaterThanOrEqual(boxes[i - 1]![1]);
    for (const [name, pane] of [["Machine", "machine"], ["Copilot", "copilot"], ["Bed", "bed"], ["More", "more"]] as const) {
      await rail.getByRole("button", { name, exact: true }).click();
      await expect(page.locator(`.phone-main.m-${pane}`)).toHaveCount(1);
      await page.waitForTimeout(200);
      await page.screenshot({ path: `${OUT}/duo-${size.name}-${pane}.png` });
      expect(await underClock(page)).toEqual([]);
      expect(await overflowing(page)).toEqual([]);
    }
    await rail.getByRole("button", { name: "Machine", exact: true }).click();
    await swipe(page, 0.6, 0.15);
    await expect(page.locator(".phone-main.m-copilot")).toHaveCount(1);
    await swipe(page, 0.15, 0.6);
    await expect(page.locator(".phone-main.m-machine")).toHaveCount(1);
    // nothing before the first page
    await swipe(page, 0.15, 0.6);
    await expect(page.locator(".phone-main.m-machine")).toHaveCount(1);
    // the menu stays clear of the clock too
    await page.getByRole("button", { name: "Machine, search and settings" }).click();
    await expect(page.getByRole("button", { name: "Search and commands" })).toBeVisible();
    await page.waitForTimeout(300);
    expect(await underClock(page)).toEqual([]);
    await page.context().close();
  });
}

test("iPhone Duo open: panes side by side, clear of the clock; partly folded, no pane crosses the fold", async ({ browser }) => {
  const flat = await duo(browser, 951, 669);
  await expect(flat.locator(".ws.mode-tablet")).toBeVisible();
  await flat.screenshot({ path: `${OUT}/duo-open.png` });
  expect(await underClock(flat)).toEqual([]);
  expect(await overflowing(flat)).toEqual([]);
  await flat.context().close();

  const fold = { x: 455.5, y: 0, width: 40, height: 669 };
  const bent = await duo(browser, 951, 669, fold);
  await bent.screenshot({ path: `${OUT}/duo-folded.png` });
  const crossing = await bent.locator(".ws .pane").evaluateAll(
    (els, f) => els.map((e) => ({ id: e.className, r: e.getBoundingClientRect() })).filter(({ r }) => r.left < f.x - 1 && r.right > f.x + 1).map((x) => x.id),
    fold,
  );
  expect(crossing).toEqual([]);
  expect(await overflowing(bent)).toEqual([]);
  await bent.context().close();
});
