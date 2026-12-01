import { expect, test, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * Smoke: every preset in both themes, tablet and phone widths, the 3D bed, focus and the palette.
 * Screenshots go to packages/web/test-results/. STOP must be visible and on top everywhere.
 */

const OUT = fileURLToPath(new URL("../test-results/", import.meta.url));
mkdirSync(OUT, { recursive: true });
const base = (): string => {
  const u = process.env["E2E_BASE_URL"];
  if (!u) throw new Error("E2E_BASE_URL not set (global setup failed?)");
  return u;
};

const PRESETS = ["run", "plan", "setup", "inspect"] as const;
const THEMES = ["dark", "light"] as const;

const GCODE = `G21 G90 G54
G0 Z5
G0 X0 Y0
G1 Z-1 F300
G1 X40 F800
G1 Y30
G1 X0
G1 Y0
G2 X20 Y15 I10 J7.5
G0 Z5
M30
`;

test.beforeAll(async () => {
  // a library file for the bed toolpath, and a proposed probe plan (shows the plan card + attention)
  const up = await fetch(`${base()}/api/files`, { method: "POST", headers: { "content-type": "application/octet-stream", "x-filename": "pocket-e2e.nc" }, body: GCODE });
  expect(up.ok).toBeTruthy();
  const ws = new WebSocket(`${base().replace("http", "ws")}/ws`);
  await new Promise<void>((res, rej) => {
    ws.onopen = () => res();
    ws.onerror = () => rej(new Error("ws error"));
  });
  // home first so the classifier can check motion, then propose the routine
  ws.send(JSON.stringify({ type: "home" }));
  await new Promise((r) => setTimeout(r, 1500));
  // put G54 mid-bed so the toolpath and origin land inside the travel envelope
  ws.send(JSON.stringify({ type: "command", line: "G10 L2 P1 X-150 Y-130 Z-60" }));
  await new Promise((r) => setTimeout(r, 300));
  ws.send(JSON.stringify({ type: "command", line: "$#" }));
  ws.send(JSON.stringify({ type: "command", line: "$G" }));
  ws.send(JSON.stringify({ type: "routineSubmit", routine: { routine: "probeZ", opts: { x: -100, y: -100, maxDepth: 30, zeroWcs: "G54" } } }));
  await new Promise((r) => setTimeout(r, 800));
  ws.close();
});

async function open(page: Page, opts: { theme: "dark" | "light"; preset?: string; ui?: Record<string, unknown> }): Promise<void> {
  const saved = { theme: opts.theme, preset: opts.preset ?? "plan", ...(opts.ui ?? {}) };
  await page.addInitScript((v) => {
    try {
      localStorage.setItem("z1.ui.v1", JSON.stringify(v));
    } catch {
      /* ignore */
    }
  }, saved);
  await page.goto(base());
  await expect(page.locator(".live-pill")).toContainText(/Live/, { timeout: 20000 });
}

/** STOP is visible, enabled, and nothing covers its centre. */
async function stopReachable(page: Page, selector: string): Promise<void> {
  const stop = page.locator(selector);
  await expect(stop).toBeVisible();
  await expect(stop).toBeEnabled();
  const box = await stop.boundingBox();
  expect(box).not.toBeNull();
  if (!box) return;
  const onTop = await page.evaluate(
    ([x, y, sel]) => {
      const el = document.elementFromPoint(x as number, y as number);
      return !!el && !!el.closest(sel as string);
    },
    [box.x + box.width / 2, box.y + box.height / 2, selector] as const,
  );
  expect(onTop, `${selector} is covered`).toBeTruthy();
}

async function noHorizontalScroll(page: Page): Promise<void> {
  const over = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(over).toBeLessThanOrEqual(0);
}

async function showFileOnBed(page: Page): Promise<void> {
  await page.keyboard.press("ControlOrMeta+k");
  await page.locator(".palette input").fill("show on bed pocket");
  await page.keyboard.press("Enter");
}

for (const theme of THEMES) {
  for (const preset of PRESETS) {
    test(`desktop ${preset} ${theme}`, async ({ page }) => {
      await open(page, { theme, preset });
      await showFileOnBed(page);
      await page.waitForTimeout(900);
      await stopReachable(page, ".top .stop");
      await noHorizontalScroll(page);
      await page.screenshot({ path: `${OUT}desktop-${preset}-${theme}.png` });
    });
  }
}

test("desktop 3D bed (run, light)", async ({ page }) => {
  await open(page, { theme: "light", preset: "run", ui: { bedView: "3d" } });
  await showFileOnBed(page);
  await page.waitForTimeout(2500);
  await stopReachable(page, ".top .stop");
  await page.screenshot({ path: `${OUT}desktop-run-light-3d.png` });
});

test("desktop 3D bed (run, dark)", async ({ page }) => {
  await open(page, { theme: "dark", preset: "run", ui: { bedView: "3d" } });
  await showFileOnBed(page);
  await page.waitForTimeout(2500);
  await page.screenshot({ path: `${OUT}desktop-run-dark-3d.png` });
});

test("focus bed + front view", async ({ page }) => {
  await open(page, { theme: "dark", preset: "plan", ui: { bedView: "front" } });
  await page.getByRole("button", { name: "Focus Bed" }).click();
  await page.waitForTimeout(500);
  await stopReachable(page, ".top .stop");
  await page.screenshot({ path: `${OUT}desktop-focus-bed-front-dark.png` });
  await page.getByRole("button", { name: "Restore layout" }).click();
  await expect(page.getByRole("button", { name: "Focus Bed" })).toBeVisible();
});

test("explain popover + palette keep STOP reachable", async ({ page }) => {
  await open(page, { theme: "dark", preset: "setup" });
  await page.getByRole("button", { name: /^Z work .* Explain$/ }).click();
  await expect(page.getByRole("dialog", { name: /Why Z reads/ })).toBeVisible();
  await page.screenshot({ path: `${OUT}desktop-explain-dark.png` });
  await page.keyboard.press("ControlOrMeta+k");
  await expect(page.getByRole("dialog", { name: "Command palette" })).toBeVisible();
  await stopReachable(page, ".top .stop");
  await page.screenshot({ path: `${OUT}desktop-palette-dark.png` });
});

test("stale then lost link: motion disabled, STOP still reachable", async ({ page }) => {
  let drop = false;
  let client: { close: () => Promise<void> } | undefined;
  await page.routeWebSocket(/\/ws$/, (ws) => {
    client = ws;
    const server = ws.connectToServer();
    server.onMessage((m) => {
      if (!drop) ws.send(m);
    });
  });
  await open(page, { theme: "dark", preset: "setup" });
  drop = true;
  await expect(page.locator(".live-pill")).toContainText(/Stale/, { timeout: 5000 });
  await expect(page.getByRole("button", { name: "Jog X+" })).toBeDisabled();
  await expect(page.getByRole("button", { name: "Home" })).toBeDisabled();
  await stopReachable(page, ".top .stop");
  await page.screenshot({ path: `${OUT}desktop-stale-dark.png` });
  await client?.close();
  await expect(page.locator(".stateband")).toContainText(/OFFLINE/, { timeout: 5000 });
  await stopReachable(page, ".top .stop");
  await page.screenshot({ path: `${OUT}desktop-lost-dark.png` });
});

test("split other tabs (inspect, wide)", async ({ page }) => {
  await open(page, { theme: "light", preset: "inspect" });
  await page.getByRole("button", { name: /Split: show two tools/ }).click();
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${OUT}desktop-inspect-split-light.png` });
});

test("tablet plan dark", async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  await open(page, { theme: "dark", preset: "plan" });
  await stopReachable(page, ".top .stop");
  await noHorizontalScroll(page);
  await page.screenshot({ path: `${OUT}tablet-plan-dark.png` });
});

const PHONE_TABS = [
  ["machine", "Machine"],
  ["bed", "Bed"],
  ["copilot", "Copilot"],
  ["more", "More"],
] as const;

for (const theme of THEMES) {
  test(`phone ${theme}`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await open(page, { theme });
    for (const [id, label] of PHONE_TABS) {
      await page.getByRole("navigation", { name: "Sections" }).getByRole("button", { name: label }).click();
      await page.waitForTimeout(400);
      await stopReachable(page, ".mstop");
      await noHorizontalScroll(page);
      await page.screenshot({ path: `${OUT}phone-${id}-${theme}.png` });
    }
    await page.getByRole("navigation", { name: "Sections" }).getByRole("button", { name: "Bed" }).click();
    await page.getByRole("button", { name: "Show jog pad" }).click();
    await expect(page.getByRole("button", { name: "Jog Z+" })).toBeVisible();
    await stopReachable(page, ".mstop");
    await page.screenshot({ path: `${OUT}phone-bed-jog-${theme}.png` });
  });
}
