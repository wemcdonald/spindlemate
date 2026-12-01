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

// ---------------------------------------------------------------------------
// 4th axis + part model: the demo part's rotary setup 2 with its generated STL
// ---------------------------------------------------------------------------

const ROTARY_GCODE = `( e2e: wrap around the rotary axis )
G21 G90 G55
G0 X5 Y0 Z20
G1 Z10.6 F300
G1 X-30 A720 F800
G0 Z20
G0 A0
M30
`;

type WsMsg = { type: string; [k: string]: unknown };

async function wsSession(fn: (send: (m: object) => void, next: (pred: (m: WsMsg) => boolean) => Promise<WsMsg>) => Promise<void>): Promise<void> {
  const ws = new WebSocket(`${base().replace("http", "ws")}/ws`);
  const inbox: WsMsg[] = [];
  const waiters: { pred: (m: WsMsg) => boolean; res: (m: WsMsg) => void }[] = [];
  ws.onmessage = (e) => {
    const m = JSON.parse(String(e.data)) as WsMsg;
    const w = waiters.findIndex((x) => x.pred(m));
    if (w >= 0) waiters.splice(w, 1)[0]!.res(m);
    else inbox.push(m);
  };
  await new Promise<void>((res, rej) => {
    ws.onopen = () => res();
    ws.onerror = () => rej(new Error("ws error"));
  });
  const next = (pred: (m: WsMsg) => boolean) =>
    new Promise<WsMsg>((res, rej) => {
      const i = inbox.findIndex(pred);
      if (i >= 0) return res(inbox.splice(i, 1)[0]!);
      waiters.push({ pred, res });
      setTimeout(() => rej(new Error("timed out waiting for a ws message")), 10000);
    });
  try {
    await fn((m) => ws.send(JSON.stringify(m)), next);
  } finally {
    ws.close();
  }
}

async function showOnBed(page: Page, name: string): Promise<void> {
  await page.keyboard.press("ControlOrMeta+k");
  await page.locator(".palette input").fill(`show on bed ${name}`);
  await page.keyboard.press("Enter");
}

test.describe.serial("4th axis and part model", () => {
  test.beforeAll(async () => {
    const parts = (await (await fetch(`${base()}/api/parts`)).json()) as { id: string; slug: string }[];
    const demo = parts.find((p) => p.slug === "menorah-insert");
    expect(demo, "demo part seeded by the e2e stack").toBeDefined();
    const up = await fetch(`${base()}/api/files`, { method: "POST", headers: { "content-type": "application/octet-stream", "x-filename": "menorah-rotary-e2e.nc" }, body: ROTARY_GCODE });
    expect(up.ok).toBeTruthy();
    await wsSession(async (send, next) => {
      // setup 2's zero: X0 on the free face, Y0 Z0 on the rotary axis (the demo stock's axis)
      send({ type: "command", line: "G10 L2 P2 X-60 Y-100 Z-56.265" });
      send({ type: "command", line: "G55" });
      send({ type: "command", line: "G0 A30" });
      send({ type: "command", line: "$#" });
      send({ type: "command", line: "$G" });
      send({ type: "partOpen", partId: demo!.id });
      send({ type: "runCreate", processId: `${demo!.id}:main`, quantity: 1, order: "piece_major", name: "e2e rotary" });
      const run = (await next((m) => m.type === "run" && (m["run"] as { name: string }).name === "e2e rotary"))["run"] as { id: string };
      send({ type: "runStart", runId: run.id });
      await new Promise((r) => setTimeout(r, 300));
      // skip Op 10 (vise): the run moves on to Op 20, setup 2 on the rotary
      send({ type: "opOverride", runId: run.id, piece: 1, opId: "op10", reason: "e2e: show setup 2" });
      await new Promise((r) => setTimeout(r, 600));
    });
  });

  for (const theme of THEMES) {
    test(`rotary setup on the bed, 3D (${theme})`, async ({ page }) => {
      await open(page, { theme, preset: "run", ui: { bedView: "3d" } });
      await showOnBed(page, "menorah-rotary");
      await expect(page.locator(".bed-rotary-note")).toContainText(/current setup uses the rotary/, { timeout: 10000 });
      await page.waitForTimeout(2500);
      await stopReachable(page, ".top .stop");
      await page.screenshot({ path: `${OUT}desktop-rotary-3d-${theme}.png` });
    });

    test(`rotary setup on the bed, Front + Top (${theme})`, async ({ page }) => {
      await open(page, { theme, preset: "run", ui: { bedView: "front" } });
      await showOnBed(page, "menorah-rotary");
      await expect(page.locator(".bed-svg .rotary")).toBeVisible({ timeout: 10000 });
      await expect(page.locator(".bed-svg .model-sil polygon")).toBeVisible({ timeout: 10000 });
      await page.waitForTimeout(800);
      await page.screenshot({ path: `${OUT}desktop-rotary-front-${theme}.png` });
      await page.getByRole("group", { name: "Bed view" }).getByRole("button", { name: "Top" }).click();
      await page.waitForTimeout(600);
      await page.screenshot({ path: `${OUT}desktop-rotary-top-${theme}.png` });
    });

    test(`part model in the Part tab (${theme})`, async ({ page }) => {
      await open(page, { theme, preset: "inspect" });
      await page.keyboard.press("ControlOrMeta+k");
      await page.locator(".palette input").fill("Open Part");
      await page.keyboard.press("Enter");
      const cards = page.locator(".rn-model-card");
      await expect(cards).toHaveCount(2, { timeout: 10000 });
      // the STEP cube goes through occt-import-js (WASM, lazy) in the model worker
      const step = cards.filter({ hasText: "cube-10mm.step" });
      await expect(step.locator(".rn-model-meta")).toContainText(/10\.0 × 10\.0 × 10\.0 model units · \d+ triangles/, { timeout: 30000 });
      const stl = cards.filter({ hasText: "menorah-insert.stl" });
      await expect(stl.locator(".rn-model-view canvas")).toBeVisible({ timeout: 15000 });
      await expect(stl.locator(".rn-model-meta")).toContainText(/triangles/);
      await expect(stl.getByRole("checkbox", { name: "show on bed" })).toBeChecked();
      await page.waitForTimeout(1200);
      await page.screenshot({ path: `${OUT}desktop-part-model-${theme}.png` });
      await page.locator(".rn-models").screenshot({ path: `${OUT}part-model-viewer-${theme}.png` });
    });
  }
});
