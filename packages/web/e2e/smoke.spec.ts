import { expect, test, type Page, type WebSocketRoute } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * Smoke: the desktop layout in both themes, tablet and phone widths, the 3D bed, focus and the palette,
 * the job strip (plain file and Part), the suggestions lightbulb, the draft sheet host and
 * Settings (its own page) → Features. Screenshots go to packages/web/test-results/. STOP must be visible and on
 * top everywhere.
 */

const OUT = fileURLToPath(new URL("../test-results/", import.meta.url));
mkdirSync(OUT, { recursive: true });
const base = (): string => {
  const u = process.env["E2E_BASE_URL"];
  if (!u) throw new Error("E2E_BASE_URL not set (global setup failed?)");
  return u;
};

/** A wide side column on the Journal with the Instrument as a rail (screens that need room). */
const WIDE = { wi: 330, wr: 640, rc: 0.36, peekInstrument: true, peekCopilot: false, peekOther: false, tab: "journal" };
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

async function open(page: Page, opts: { theme: "dark" | "light"; wide?: boolean; ui?: Record<string, unknown> }): Promise<void> {
  const saved = { theme: opts.theme, ...(opts.wide ? { layout: WIDE } : {}), ...(opts.ui ?? {}) };
  await page.addInitScript((v) => {
    try {
      localStorage.setItem("z1.ui.v1", JSON.stringify(v));
    } catch {
      /* ignore */
    }
  }, saved);
  await page.goto(base());
  // the phone has no Live pill while something waits: its state chip says the link is live instead
  await expect(page.locator(".live-pill", { hasText: /Live/ }).or(page.locator(".nowbar.phone .stateband:not(.tone-off):not(.is-stale)")).first()).toBeVisible({ timeout: 20000 });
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

async function showOnBed(page: Page, name: string): Promise<void> {
  await page.keyboard.press("ControlOrMeta+k");
  await page.locator(".palette input").fill(`show on bed ${name}`);
  await page.keyboard.press("Enter");
}
const showFileOnBed = (page: Page): Promise<void> => showOnBed(page, "pocket");

// the Now bar: the loaded file or the open Part on the left, the one thing waiting, its buttons
const strip = (page: Page) => page.getByRole("region", { name: "Now bar" });
const partStrip = strip;

type WsMsg = { type: string; [k: string]: unknown };

/** Route the app's socket through the test: record what the client sends, and allow injecting server messages. */
async function tapSocket(page: Page): Promise<{ sent: WsMsg[]; inject: (m: object) => void; ready: Promise<void> }> {
  const sent: WsMsg[] = [];
  let route: WebSocketRoute | undefined;
  let ready!: () => void;
  const isReady = new Promise<void>((r) => (ready = r));
  await page.routeWebSocket(/\/ws$/, (ws) => {
    route = ws;
    const server = ws.connectToServer();
    ws.onMessage((m) => {
      try {
        sent.push(JSON.parse(String(m)) as WsMsg);
      } catch {
        /* binary */
      }
      server.send(m);
    });
    server.onMessage((m) => ws.send(m));
    ready();
  });
  return { sent, inject: (m) => route?.send(JSON.stringify(m)), ready: isReady };
}

// ---------------------------------------------------------------------------
// themes, layout
// ---------------------------------------------------------------------------

for (const theme of THEMES) {
  test(`desktop ${theme}`, async ({ page }) => {
    await open(page, { theme });
    await showFileOnBed(page);
    await page.waitForTimeout(900);
    await expect(page.getByRole("tablist", { name: "Layout preset" })).toHaveCount(0);
    await stopReachable(page, ".top .stop");
    await noHorizontalScroll(page);
    await page.screenshot({ path: `${OUT}desktop-${theme}.png` });
  });
}

test("a layout saved with the old presets opens as it was; it is saved as the one layout", async ({ page }) => {
  // Review was in use: its Journal tab and Instrument rail come back.
  await open(page, { theme: "dark", ui: { preset: "review", layouts: { review: { wi: 330, wr: 640, rc: 0.36, peekInstrument: true, peekCopilot: false, peekOther: false, tab: "journal" }, operate: { tab: "camera" } } } });
  const tabs = page.getByRole("tablist", { name: "Panels" });
  await expect(tabs.getByRole("tab", { name: "Journal" })).toHaveAttribute("aria-selected", "true");
  await tabs.getByRole("tab", { name: "Console" }).click();
  await expect.poll(async () => page.evaluate(() => JSON.parse(localStorage.getItem("z1.ui.v1") ?? "{}") as Record<string, unknown>)).toMatchObject({ layout: { tab: "console", wr: 640, peekInstrument: true } });
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem("z1.ui.v1") ?? "{}") as Record<string, unknown>);
  expect(saved["preset"]).toBeUndefined();
  expect(saved["layouts"]).toBeUndefined();
});

test("side tabs: every tool on the strip (no More menu); narrow columns shrink the others to icons", async ({ page }) => {
  await open(page, { theme: "dark" });
  const tabs = page.getByRole("tablist", { name: "Panels" });
  await expect(tabs.getByRole("tab")).toHaveText(["Files", "Console", "Journal", "Tools", "Probe", "Camera"]);
  await expect(page.getByRole("button", { name: /^More/ })).toHaveCount(0);
  await tabs.getByRole("tab", { name: "Probe" }).click();
  await expect(tabs.getByRole("tab", { name: "Probe" })).toHaveAttribute("aria-selected", "true");
  // every tab fits the default column: none is scrolled out of sight
  const fits = await tabs.evaluate((el) => el.scrollWidth <= el.clientWidth + 1);
  expect(fits).toBe(true);
  await page.screenshot({ path: `${OUT}desktop-side-tabs-dark.png`, animations: "disabled" });
});

test("collapsed panes say what they are: Copilot's status, every tool in the Panels strip", async ({ page }) => {
  await open(page, { theme: "dark", ui: { layout: { wi: 330, wr: 420, rc: 0.64, peekInstrument: true, peekCopilot: false, peekOther: true, tab: "files" } } });
  const rail = page.getByRole("region", { name: "Panels (collapsed)" });
  await expect(rail.getByRole("button", { name: "Camera" })).toBeVisible();
  await expect(rail.getByRole("button", { name: "Files" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Instrument (collapsed)" })).toContainText(/Z /);
  // every tool's name fits the strip at the default column width
  expect(await rail.locator(".ritems").evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await page.screenshot({ path: `${OUT}desktop-rails-dark.png`, animations: "disabled" });
  // a tool's button opens the pane on that tab
  await rail.getByRole("button", { name: "Camera" }).click();
  await expect(page.getByRole("tablist", { name: "Panels" }).getByRole("tab", { name: "Camera" })).toHaveAttribute("aria-selected", "true");
  // Copilot collapsed: icon, name and a one-line status, with an explicit expand button
  await page.getByRole("button", { name: "Collapse Copilot" }).click();
  const cp = page.getByRole("region", { name: "Copilot (collapsed)" });
  await expect(cp).toContainText(/messages|No messages yet/);
  await page.screenshot({ path: `${OUT}desktop-rail-copilot-dark.png`, animations: "disabled" });
  await cp.getByRole("button", { name: "Expand Copilot" }).last().click();
  await expect(page.getByRole("region", { name: "Copilot (collapsed)" })).toHaveCount(0);
});

test("desktop 3D bed (operate, light)", async ({ page }) => {
  await open(page, { theme: "light", ui: { bedView: "3d" } });
  await showFileOnBed(page);
  await page.waitForTimeout(2500);
  await stopReachable(page, ".top .stop");
  await page.screenshot({ path: `${OUT}desktop-operate-light-3d.png` });
});

test("desktop 3D bed (operate, dark)", async ({ page }) => {
  await open(page, { theme: "dark", ui: { bedView: "3d" } });
  await showFileOnBed(page);
  await page.waitForTimeout(2500);
  await page.screenshot({ path: `${OUT}desktop-operate-dark-3d.png` });
});

test("focus bed + front view", async ({ page }) => {
  await open(page, { theme: "dark", ui: { bedView: "front" } });
  await page.getByRole("button", { name: "Focus Bed" }).click();
  await page.waitForTimeout(500);
  await stopReachable(page, ".top .stop");
  await page.screenshot({ path: `${OUT}desktop-focus-bed-front-dark.png` });
  await page.getByRole("button", { name: "Restore layout" }).click();
  await expect(page.getByRole("button", { name: "Focus Bed" })).toBeVisible();
});

test("explain popover + palette keep STOP reachable", async ({ page }) => {
  await open(page, { theme: "dark" });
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
  await open(page, { theme: "dark" });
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

test("split other tabs (review, wide)", async ({ page }) => {
  await open(page, { theme: "light", wide: true });
  await page.getByRole("button", { name: /Split: show two tools/ }).click();
  await expect(page.locator(".splitbody")).toBeVisible();
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${OUT}desktop-review-split-light.png` });
});

test("tablet operate dark", async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  await open(page, { theme: "dark" });
  await showFileOnBed(page);
  await expect(strip(page)).toContainText("pocket-e2e.nc");
  await stopReachable(page, ".top .stop");
  await noHorizontalScroll(page);
  await page.screenshot({ path: `${OUT}tablet-operate-dark.png` });
});

// ---------------------------------------------------------------------------
// job strip (plain file), suggestions, sheet host, Features
// ---------------------------------------------------------------------------

test("job strip: no file loaded, and the Open a Part menu", async ({ page }) => {
  await open(page, { theme: "dark" });
  await expect(strip(page)).toContainText("No file loaded");
  await strip(page).getByRole("button", { name: /Open a Part/ }).click();
  const menu = page.getByRole("menu", { name: "Parts" });
  await expect(menu.getByRole("menuitem", { name: /Menorah insert/ })).toBeVisible();
  await expect(menu.getByRole("menuitem", { name: "New Part…" })).toBeVisible();
  await expect(menu.getByRole("menuitem", { name: "Open a folder or repo" })).toBeVisible();
  await expect(menu.getByRole("menuitem", { name: "Make one from today's session" })).toBeVisible();
  await page.screenshot({ path: `${OUT}desktop-strip-empty-menu-dark.png`, animations: "disabled" });
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
});

for (const theme of THEMES) {
  test(`job strip: a loaded file shows tools, WCS, time and the travel check (${theme})`, async ({ page }) => {
    await open(page, { theme });
    await showFileOnBed(page);
    const s = strip(page);
    await expect(s).toContainText("pocket-e2e.nc");
    await expect(s.locator(".chip", { hasText: "current tool" })).toBeVisible();
    await expect(s.locator(".chip", { hasText: /^Work origin 1$/ })).toBeVisible();
    await expect(s.locator(".chip", { hasText: /min/ })).toBeVisible();
    // G54 is mid-bed (beforeAll), so the 40 × 30 pocket is well inside travel
    await expect(s.locator(".chip.travel")).toHaveText("✓ inside travel", { timeout: 10000 });
    await expect(s.getByRole("button", { name: /^Run/ })).toBeEnabled();
    await stopReachable(page, ".top .stop");
    await page.screenshot({ path: `${OUT}desktop-strip-file-${theme}.png` });
    await s.screenshot({ path: `${OUT}strip-file-${theme}.png` });
  });
}

test("job strip: a file past the travel limits warns, and Run asks first", async ({ page }) => {
  // the same pocket, 300 mm further in X: clearly outside the 205 mm envelope
  const far = GCODE.replace(/X40/g, "X340").replace("X20 Y15 I10", "X320 Y15 I10");
  const up = await fetch(`${base()}/api/files`, { method: "POST", headers: { "content-type": "application/octet-stream", "x-filename": "far-e2e.nc" }, body: far });
  expect(up.ok).toBeTruthy();
  await open(page, { theme: "dark" });
  await showOnBed(page, "far-e2e");
  const s = strip(page);
  await expect(s).toContainText("far-e2e.nc");
  await expect(s.locator(".chip.travel")).toHaveText(/outside travel/, { timeout: 10000 });
  await s.getByRole("button", { name: /^Run/ }).click();
  await expect(s.getByText("Outside travel. Run anyway?")).toBeVisible();
  await s.screenshot({ path: `${OUT}strip-file-outside-dark.png` });
  await s.getByRole("button", { name: "Cancel" }).click();
  await expect(s.getByRole("button", { name: /^Run/ })).toBeVisible();
  // tidy up: later tests expect only the pocket in the library
  const files = (await (await fetch(`${base()}/api/files`)).json()) as { id: string; name: string }[];
  const id = files.find((f) => f.name === "far-e2e.nc")?.id;
  if (id) {
    const ws = new WebSocket(`${base().replace("http", "ws")}/ws`);
    await new Promise<void>((res) => (ws.onopen = () => res()));
    ws.send(JSON.stringify({ type: "deleteLibraryFile", id }));
    await new Promise((r) => setTimeout(r, 300));
    ws.close();
  }
});

const SUGGESTION = {
  id: "sg-e2e-1",
  trigger: "file_repeat",
  title: "Running this file again?",
  body: "You ran `pocket-e2e.nc` at 10:12 and 11:05. Save it as a Part and I'll keep the file, the setup and the steps between runs together, and count pieces.",
  actions: [
    { id: "make", label: "Make a Part from today", kind: "draft_session", primary: true },
    { id: "later", label: "Not now", kind: "dismiss", primary: false },
    { id: "never", label: "Don't suggest this", kind: "never", primary: false },
  ],
  context: { from: 1700000000000, to: 1700000600000 },
  createdAt: 1700000600000,
};

test("suggestions: sent on connect, the bulb shows the newest, a button reports the choice", async ({ page }) => {
  const tap = await tapSocket(page);
  await open(page, { theme: "dark" });
  await tap.ready;
  await expect.poll(() => tap.sent.some((m) => m.type === "suggestionsList")).toBeTruthy();
  await expect(page.getByRole("button", { name: "Suggestions (none)" })).toBeVisible();
  tap.inject({ type: "suggestions", suggestions: [SUGGESTION] });
  const bulb = page.getByRole("button", { name: "Suggestions (1)" });
  await expect(bulb).toBeVisible();
  await bulb.click();
  const pop = page.getByRole("dialog", { name: "Suggestion" });
  await expect(pop.getByRole("heading", { name: "Running this file again?" })).toBeVisible();
  await expect(pop.getByRole("button", { name: "Make a Part from today" })).toHaveClass(/primary/);
  await expect(pop.getByRole("button", { name: "What's a Part?" })).toBeVisible();
  await stopReachable(page, ".top .stop");
  await page.screenshot({ path: `${OUT}desktop-suggestion-dark.png`, animations: "disabled" });
  await pop.getByRole("button", { name: "Not now" }).click();
  await expect(pop).toBeHidden();
  await expect.poll(() => tap.sent.find((m) => m.type === "suggestionAct")).toMatchObject({ id: "sg-e2e-1", actionId: "later" });
  await expect(page.getByRole("button", { name: "Suggestions (none)" })).toBeVisible();
});

test("suggestions: light theme, closes on outside click", async ({ page }) => {
  const tap = await tapSocket(page);
  await open(page, { theme: "light" });
  await tap.ready;
  await showFileOnBed(page);
  await expect(page.getByRole("button", { name: "Suggestions (none)" })).toBeVisible();
  tap.inject({ type: "suggestions", suggestions: [SUGGESTION] });
  await page.getByRole("button", { name: "Suggestions (1)" }).click();
  const pop = page.getByRole("dialog", { name: "Suggestion" });
  await expect(pop).toBeVisible();
  await page.screenshot({ path: `${OUT}desktop-suggestion-light.png`, animations: "disabled" });
  await page.mouse.click(700, 600);
  await expect(pop).toBeHidden();
});

test("a draft suggestion asks for the draft and opens the sheet beside the Copilot", async ({ page }) => {
  const tap = await tapSocket(page);
  await open(page, { theme: "dark" });
  await tap.ready;
  // the server's own (empty) list first, so it can't replace the injected one
  await expect(page.getByRole("button", { name: "Suggestions (none)" })).toBeVisible();
  tap.inject({ type: "suggestions", suggestions: [SUGGESTION] });
  await page.getByRole("button", { name: "Suggestions (1)" }).click();
  await page.getByRole("dialog", { name: "Suggestion" }).getByRole("button", { name: "Make a Part from today" }).click();
  await expect.poll(() => tap.sent.find((m) => m.type === "draftFromSession")).toMatchObject({ from: 1700000000000, to: 1700000600000 });
  expect(tap.sent.find((m) => m.type === "suggestionAct")).toMatchObject({ id: "sg-e2e-1", actionId: "make" });
  // the server's draft (stream C builds the real one): the sheet opens for it
  tap.inject({
    type: "draft",
    draft: {
      id: "dr-e2e-1",
      origin: { kind: "session", from: 1700000000000, to: 1700000600000 },
      partId: undefined,
      name: "Pocket from today",
      setups: [],
      ops: [],
      questions: [],
      found: undefined,
      timeline: [],
      selection: { from: 1700000000000, to: 1700000600000 },
      leftOut: [],
      createdAt: 1700000600000,
    },
  });
  const sheet = page.getByRole("dialog", { name: "Draft steps" });
  await expect(sheet).toBeVisible();
  // over Instrument + Bed only: the Copilot column stays visible and usable
  const sb = await sheet.boundingBox();
  const cp = await page.locator(".pane-copilot").boundingBox();
  expect(sb && cp && sb.x + sb.width <= cp.x + 1).toBeTruthy();
  await expect(page.locator(".pane-copilot")).toBeVisible();
  await stopReachable(page, ".top .stop");
  await page.screenshot({ path: `${OUT}desktop-sheet-host-dark.png` });
  await page.keyboard.press("Escape");
  await expect(sheet).toBeHidden();
  await expect(page.locator(".stateband")).toContainText(/IDLE/);
});

test("Settings → Features: suggestions on/off hides the bulb, optional features listed", async ({ page }) => {
  await open(page, { theme: "dark" });
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("navigation", { name: "Settings sections" }).getByRole("button", { name: /^Features/ }).click();
  const features = page.getByRole("group", { name: "Features" });
  await expect(features).toBeVisible();
  await expect(features.getByRole("list", { name: "Optional features" }).getByRole("listitem")).toHaveCount(5);
  await expect(features).toContainText("Notifications");
  await expect(features).toContainText("Safety features are always on");
  await features.scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${OUT}desktop-settings-features-dark.png` });
  const toggle = features.getByRole("checkbox", { name: /Suggestions/ });
  await expect(toggle).toBeChecked();
  try {
    await toggle.uncheck();
    await expect(page.locator(".bulb")).toHaveCount(0);
    await toggle.check();
    await expect(page.locator(".bulb")).toHaveCount(1);
  } finally {
    // later tests need the bulb whatever happened here
    await fetch(`${base()}/api/settings/features`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ suggestions: true, neverSuggest: [] }) });
  }
});

test("teaching empty states: Files, Console, Journal", async ({ page }) => {
  // a fresh controller: no library files, no console lines, no journal events
  await page.routeWebSocket(/\/ws$/, (ws) => {
    const server = ws.connectToServer();
    server.onMessage((m) => {
      const msg = JSON.parse(String(m)) as WsMsg;
      if (msg.type === "hello") ws.send(JSON.stringify({ ...msg, library: [], console: [] }));
      else if (msg.type === "library") ws.send(JSON.stringify({ ...msg, files: [] }));
      else if (msg.type !== "console" && msg.type !== "offsetChange") ws.send(m);
    });
  });
  await page.route(/\/api\/events/, (r) => r.fulfill({ json: { events: [], nextBefore: undefined, types: [], sources: [] } }));
  await open(page, { theme: "dark" });
  const body = page.locator(".other-body");
  await expect(body.locator(".teach")).toContainText("No files yet");
  await expect(body.locator(".teach").getByRole("button", { name: "Choose files" })).toBeVisible();
  await body.screenshot({ path: `${OUT}empty-files-dark.png` });
  await page.getByRole("tablist", { name: "Panels" }).getByRole("tab", { name: "Console" }).click();
  await expect(body.locator(".teach")).toContainText("Nothing sent yet");
  await body.locator(".teach").getByRole("button", { name: "Type a command" }).click();
  await expect(page.locator(".mdi input")).toBeFocused();
  await body.screenshot({ path: `${OUT}empty-console-dark.png` });
  await page.getByRole("tablist", { name: "Panels" }).getByRole("tab", { name: "Journal" }).click();
  await expect(body.locator(".teach")).toContainText("The journal is empty", { timeout: 5000 });
  await body.screenshot({ path: `${OUT}empty-journal-dark.png` });
  await body.locator(".teach").getByRole("button", { name: "Open the Console" }).click();
  await expect(page.getByRole("tablist", { name: "Panels" }).getByRole("tab", { name: "Console" })).toHaveAttribute("aria-selected", "true");
});

// ---------------------------------------------------------------------------
// phone
// ---------------------------------------------------------------------------

/** Phone: a section from the tabs, bringing them up first if they've slid away. */
async function phoneTab(page: Page, label: string): Promise<void> {
  const tab = page.getByRole("navigation", { name: "Sections" }).getByRole("button", { name: label, exact: true });
  await page.waitForTimeout(250); // tabs on their way out
  if (!(await tab.isVisible())) await page.getByRole("button", { name: /^Show sections/ }).click();
  await tab.click();
}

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
    await showFileOnBed(page);
    for (const [id, label] of PHONE_TABS) {
      await phoneTab(page, label);
      await page.waitForTimeout(400);
      if (id === "machine" || id === "bed") await expect(page.locator(".job-card")).toContainText("pocket-e2e.nc");
      if (id === "more") await expect(page.getByRole("tablist", { name: "Panels" }).getByRole("tab")).toHaveText(["Files", "Console", "Journal", "Tools", "Probe", "Camera"]);
      // STOP is in the line on top on every tab, well away from the copilot's Send button
      await stopReachable(page, ".lstop");
      if (id === "copilot") {
        const [stop, box] = await Promise.all([page.locator(".lstop").boundingBox(), page.locator(".composer .box").boundingBox()]);
        expect(box!.y - (stop!.y + stop!.height)).toBeGreaterThan(300);
      }
      await noHorizontalScroll(page);
      await page.screenshot({ path: `${OUT}phone-${id}-${theme}.png` });
    }
    await phoneTab(page, "Bed");
    await page.getByRole("button", { name: "Show jog pad" }).click();
    await expect(page.getByRole("button", { name: "Jog Z+" })).toBeVisible();
    await stopReachable(page, ".lstop");
    await page.screenshot({ path: `${OUT}phone-bed-jog-${theme}.png` });
  });
}

test("phone: the suggestion popover fits the screen", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const tap = await tapSocket(page);
  await open(page, { theme: "dark" });
  await tap.ready;
  tap.inject({ type: "suggestions", suggestions: [SUGGESTION] });
  await page.getByRole("button", { name: "Suggestions (1)" }).click();
  const pop = page.getByRole("dialog", { name: "Suggestion" });
  await expect(pop).toBeVisible();
  const b = await pop.boundingBox();
  expect(b && b.x >= 0 && b.x + b.width <= 390).toBeTruthy();
  await noHorizontalScroll(page);
  await stopReachable(page, ".lstop");
  await page.screenshot({ path: `${OUT}phone-suggestion-dark.png`, animations: "disabled" });
});

// ---------------------------------------------------------------------------
// Part open: the job strip's Part mode, then a run (4th axis + part model)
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

test("job strip: Part mode (no run), drawer, Part tab, close", async ({ page }) => {
  await open(page, { theme: "dark" });
  await strip(page).getByRole("button", { name: /Open a Part|Parts/ }).click();
  await page.getByRole("menu", { name: "Parts" }).getByRole("menuitem", { name: /Menorah insert/ }).click();
  const ps = partStrip(page);
  await expect(ps).toContainText("Menorah insert", { timeout: 10000 });
  await expect(ps).toContainText("No run yet");
  // the Part tab appears among the side tabs while a Part is open
  await expect(page.getByRole("tablist", { name: "Panels" }).getByRole("tab", { name: "Part" })).toBeVisible();
  // first, so a narrow column never scrolls it away; and first on the collapsed strip, all names fitting
  await expect(page.getByRole("tablist", { name: "Panels" }).getByRole("tab").first()).toHaveText("Part");
  await page.getByRole("button", { name: "Collapse Panels" }).click();
  const rail = page.getByRole("region", { name: "Panels (collapsed)" });
  await expect(rail.locator(".rtab").first()).toHaveText("Part");
  expect(await rail.locator(".ritems").evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await page.screenshot({ path: `${OUT}desktop-rail-tools-part-dark.png`, animations: "disabled" });
  await rail.getByRole("button", { name: "Expand Panels" }).click();
  // choosing the Part showed it: docked above the bed, which gives up the room (nothing is covered)
  const drawer = page.getByRole("region", { name: "Part view" });
  await expect(drawer).toBeVisible();
  const bed = await page.locator(".centre .pane-bed").boundingBox();
  const d = await drawer.boundingBox();
  const c = await page.locator(".centre").boundingBox();
  expect(d && c && d.height <= c.height * 0.62).toBeTruthy();
  expect(d && bed && bed.y >= d.y + d.height - 1 && bed.height > 150).toBeTruthy();
  await stopReachable(page, ".top .stop");
  await page.screenshot({ path: `${OUT}desktop-strip-part-drawer-dark.png` });
  await page.keyboard.press("Escape");
  await expect(drawer).toBeHidden();
  await ps.screenshot({ path: `${OUT}strip-part-norun-dark.png` });
  await ps.getByRole("button", { name: "Steps & details" }).click();
  await expect(drawer).toBeVisible();
  await drawer.getByRole("button", { name: "Hide" }).click();
  await expect(drawer).toBeHidden();
  // the Part's name is the menu of Parts, and closes this one
  await ps.getByRole("button", { name: /Menorah insert/ }).click();
  await page.getByRole("menu", { name: "Parts" }).getByRole("menuitem", { name: "Close this Part" }).click();
  await expect(strip(page)).toBeVisible();
  await expect(page.getByRole("tablist", { name: "Panels" }).getByRole("tab", { name: "Part" })).toHaveCount(0);
});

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
    test(`job strip: Part run with piece, setups and the person's next step (${theme})`, async ({ page }) => {
      await open(page, { theme });
      const ps = partStrip(page);
      await expect(ps).toContainText("Menorah insert", { timeout: 10000 });
      await expect(ps).toContainText("piece 1 of 1 · setup 2 of 2");
      // Op 10 skipped (done), Op 20 current
      await expect(ps.locator(".nb-segs i.done")).toHaveCount(1);
      await expect(ps.locator(".nb-segs i.current")).toHaveCount(1);
      await expect(ps.locator(".nb-step")).toContainText("Move the bar to the rotary chuck");
      // Op 20 is a manual step, so the person is needed now: its checklist is the thing waiting
      await expect(ps).toContainText("Piece 1: checklist");
      await expect(ps.getByRole("button", { name: "Done" })).toBeVisible();
      await ps.screenshot({ path: `${OUT}strip-part-run-${theme}.png` });
      await ps.getByRole("button", { name: "Steps & details" }).click();
      await expect(page.getByRole("region", { name: "Part view" })).toBeVisible();
      await stopReachable(page, ".top .stop");
      await page.screenshot({ path: `${OUT}desktop-strip-part-run-${theme}.png` });
    });

    test(`Now bar: cut-off text opens in full on hover and with "more" (${theme})`, async ({ page }) => {
      await page.setViewportSize({ width: 1100, height: 800 });
      await open(page, { theme });
      const bar = page.getByRole("region", { name: "Now bar" });
      await expect(bar).toContainText("Piece 1: checklist", { timeout: 10000 });
      const more = bar.getByRole("button", { name: "more ▾" });
      await expect(more).toBeVisible();
      const full = page.getByRole("dialog", { name: "Full text" });
      // hover: the whole checklist, one item per line
      await bar.locator(".nb-detail").hover();
      await expect(full).toBeVisible();
      await expect(full.getByRole("listitem")).toHaveCount(4);
      await expect(full).toContainText("Install the 3D probe and register it (T9999)");
      await page.waitForTimeout(200); // past the fade-in
      await page.screenshot({ path: `${OUT}nowbar-full-text-${theme}.png` });
      await page.mouse.move(5, 790);
      await expect(full).toBeHidden();
      // "more" pins it until pressed again or Escape
      await more.click();
      await expect(full).toBeVisible();
      await page.mouse.move(5, 790);
      await page.waitForTimeout(400);
      await expect(full).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(full).toBeHidden();
    });

    test(`phone: the Now bar sheet shows the whole checklist (${theme})`, async ({ page }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await open(page, { theme });
      const bar = page.getByRole("region", { name: "Now bar" });
      await bar.getByRole("button", { name: "Read" }).click();
      await expect(bar.locator(".nb-sheet").getByRole("listitem")).toHaveCount(4);
      await expect(bar.locator(".nb-sheet")).toContainText("Install the 3D probe and register it (T9999)");
      await noHorizontalScroll(page);
    });

    test(`phone: the Part run card (${theme})`, async ({ page }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await open(page, { theme });
      const card = page.locator(".job-card.part");
      await expect(card).toContainText("Menorah insert", { timeout: 10000 });
      await expect(card).toContainText("piece 1/1");
      await expect(card).toContainText("You now: Move the bar to the rotary chuck");
      await stopReachable(page, ".lstop");
      await noHorizontalScroll(page);
      await page.screenshot({ path: `${OUT}phone-part-run-${theme}.png` });
    });

    test(`rotary setup on the bed, 3D (${theme})`, async ({ page }) => {
      await open(page, { theme, ui: { bedView: "3d" } });
      await showOnBed(page, "menorah-rotary");
      await expect(page.locator(".bed-rotary-note")).toContainText(/current setup uses the rotary/, { timeout: 10000 });
      await page.waitForTimeout(2500);
      await stopReachable(page, ".top .stop");
      await page.screenshot({ path: `${OUT}desktop-rotary-3d-${theme}.png` });
    });

    test(`rotary setup on the bed, Front + Top (${theme})`, async ({ page }) => {
      await open(page, { theme, ui: { bedView: "front" } });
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
      await open(page, { theme, wide: true });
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
