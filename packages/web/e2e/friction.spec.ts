import { expect, test, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { startStack, type Stack } from "./stack.ts";

/**
 * Small things that got in the way at the machine: Send on a phone needing two taps, "Go to" opening
 * off the screen, Probe Z looking dead while its question sat elsewhere, Review doing nothing, and no
 * way to park when a job ends. Its own stack, so its job and offsets don't leak into the other specs.
 */

const OUT = fileURLToPath(new URL("../test-results/", import.meta.url));
mkdirSync(OUT, { recursive: true });

let stack: Stack;
test.beforeAll(async () => {
  stack = await startStack();
});
test.afterAll(async () => {
  await stack?.stop();
});

async function wsSend(msgs: object[], gapMs = 400): Promise<void> {
  const ws = new WebSocket(`${stack.baseUrl.replace("http", "ws")}/ws`);
  await new Promise((ok) => (ws.onopen = ok));
  for (const m of msgs) {
    ws.send(JSON.stringify(m));
    await new Promise((r) => setTimeout(r, gapMs));
  }
  ws.close();
}

type Msg = { type?: string } & Record<string, unknown>;
/** Watch what the page sends, and optionally answer in the server's place. */
async function tap(page: Page): Promise<{ sent: Msg[]; inject: (m: object) => void; drop: (type: string) => void }> {
  const sent: Msg[] = [];
  const dropped = new Set<string>();
  let inject: (m: object) => void = () => {};
  await page.routeWebSocket(/\/ws$/, (ws) => {
    const server = ws.connectToServer();
    inject = (m) => ws.send(JSON.stringify(m));
    ws.onMessage((m) => {
      const msg = JSON.parse(String(m)) as Msg;
      sent.push(msg);
      if (!dropped.has(String(msg.type))) server.send(m);
    });
  });
  return { sent, inject: (m) => inject(m), drop: (t) => dropped.add(t) };
}

async function openPage(page: Page): Promise<void> {
  await page.goto(stack.baseUrl);
  await expect(page.locator(".live-pill", { hasText: /Live/ }).or(page.locator(".nowbar.phone .stateband:not(.tone-off):not(.is-stale)")).first()).toBeVisible({ timeout: 20000 });
}

const homed = async (): Promise<void> => {
  await wsSend([{ type: "home" }], 2500);
};

test.describe("phone", () => {
  test.use({ viewport: { width: 390, height: 700 }, hasTouch: true, isMobile: true });

  const section = async (page: Page, label: string) => {
    const tab = page.getByRole("navigation", { name: "Sections" }).getByRole("button", { name: label, exact: true });
    await page.waitForTimeout(300);
    if (!(await tab.isVisible())) await page.getByRole("button", { name: /^Show sections/ }).click();
    await tab.click();
  };

  test("one tap on Send sends once, and leaves the keyboard's field focused", async ({ page }) => {
    const t = await tap(page);
    t.drop("copilotSend");
    await openPage(page);
    await section(page, "Copilot");
    const field = page.locator(".copilot-body textarea, .chat textarea, textarea").first();
    await field.tap();
    await field.fill("Is the vacuum on?");
    // what the phone does on a tap outside the field: the field loses focus, and the layout moves
    await page.getByRole("button", { name: "Send", exact: true }).tap();
    await expect.poll(() => t.sent.filter((m) => m.type === "copilotSend").length).toBe(1);
    await page.waitForTimeout(400);
    expect(t.sent.filter((m) => m.type === "copilotSend")).toHaveLength(1);
    await expect(field).toBeFocused();
  });

  test("Go to opens inside the screen wherever its button is", async ({ page }) => {
    await openPage(page);
    await section(page, "Machine");
    const btn = page.getByRole("button", { name: /^Go to/ }).first();
    await btn.evaluate((el) => el.scrollIntoView({ block: "end" }));
    await btn.click();
    const menu = page.getByRole("dialog", { name: "Go to" });
    await expect(menu).toBeVisible();
    await page.waitForTimeout(300);
    const box = (await menu.boundingBox())!;
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.y + box.height).toBeLessThanOrEqual(700);
    await page.screenshot({ path: `${OUT}phone-goto.png` });
  });
});

test("Probe Z asks under its own button, and can't be pressed again meanwhile", async ({ page }) => {
  await homed();
  await wsSend([{ type: "command", line: "M493.2 T9999" }, { type: "probeCheck" }], 1200);
  const t = await tap(page);
  await openPage(page);
  await page.keyboard.press("ControlOrMeta+k");
  await page.locator(".palette input").fill("Probe Z here");
  await page.keyboard.press("Enter");
  const form = page.locator("fieldset", { has: page.locator("legend", { hasText: "Z probe" }) });
  const go = form.getByRole("button", { name: "Probe Z" });
  await expect(go).toBeEnabled();
  await go.click();
  const ask = form.getByRole("group", { name: "Waiting for you" });
  await expect(ask).toBeVisible({ timeout: 10_000 });
  await expect(go).toBeDisabled();
  await page.screenshot({ path: `${OUT}probe-question-inline.png` });
  // a second press from elsewhere is refused by name, and adds no plan
  const plans = async () => ((await (await fetch(`${stack.baseUrl}/api/plans`)).json()) as unknown[]).length;
  const before = await plans();
  await wsSend([{ type: "routineSubmit", start: true, routine: { routine: "probeZ", opts: { fromHere: true, maxDepth: 5 } } }]);
  expect(await plans()).toBe(before);
  await ask.getByRole("button", { name: /^(Cancel plan|Stop plan)$/ }).click();
  await expect(ask).toBeHidden({ timeout: 10_000 });
  await expect(go).toBeEnabled({ timeout: 10_000 });
  expect(t.sent.filter((m) => m.type === "routineSubmit")).toHaveLength(1);
});

test("Review in the Now bar shows the plan's card; a plan that stops for hands says where", async ({ page }) => {
  const t = await tap(page);
  await openPage(page);
  const verdict = { verdict: "auto", categories: [], reasons: [] };
  const step = (index: number, description: string, gcode: string[]) => ({ index, description, gcode, status: "pending", output: [], verdict });
  t.inject({
    type: "plan",
    plan: { id: "p-hands", title: "Swap and measure", summary: "", source: "copilot", mode: "auto", status: "proposed", steps: [step(0, "Raise Z", ["G53 G0 Z-1"]), step(1, "Dwell", ["G4 P0.1"]), step(2, "Put T3 in", ["M6 T3"]), step(3, "Raise Z again", ["G53 G0 Z-1"])], results: {}, createdAt: Date.now(), updatedAt: Date.now() },
  });
  const card = page.locator(".plan", { hasText: "Swap and measure" }).first();
  await expect(card).toContainText("fit T3");
  await expect(card.locator(".step", { hasText: "Put T3 in" })).toBeVisible(); // never folded away
  const bar = page.getByRole("region", { name: "Now bar" });
  await bar.getByRole("button", { name: "Review" }).click();
  await expect(card).toHaveClass(/shown/);
  await expect(card).toBeInViewport();
  await page.screenshot({ path: `${OUT}plan-hands.png` });
});

test("a finished job offers Park, and the offer goes once the head has moved", async ({ page }) => {
  await homed();
  const up = await fetch(`${stack.baseUrl}/api/files`, { method: "POST", headers: { "content-type": "application/octet-stream", "x-filename": "park-e2e.nc" }, body: "G21\nG90\nG53 G0 Z-1\nG53 G0 X-120 Y-90\nM2\n" });
  expect(up.ok).toBeTruthy();
  const f = (await up.json()) as { id: string };
  await openPage(page);
  const bar = page.getByRole("region", { name: "Now bar" });
  await expect(bar.getByRole("button", { name: "Park the head" })).toBeHidden();
  await wsSend([{ type: "runLibraryFile", id: f.id }]);
  const park = bar.getByRole("button", { name: "Park the head" });
  await expect(park).toBeVisible({ timeout: 30_000 });
  await page.screenshot({ path: `${OUT}nowbar-park.png` });
  await park.click();
  await expect(park).toBeHidden({ timeout: 10_000 });
});
