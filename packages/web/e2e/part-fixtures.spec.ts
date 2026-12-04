import { expect, test, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { createServer as netServer } from "node:net";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { createServer, type ViteDevServer } from "vite";

/**
 * The Part view pieces with fixtures, no machine and no server: a Vite dev server for
 * dev-part.html (configFile: false, so there's no /ws or /api proxy to the live server on :8080).
 * DraftReview with the repo (M3) and session (M4) drafts, the concept card, and the Runs section
 * on the demo menorah run. Screenshots go to packages/web/test-results/.
 */

const WEB = fileURLToPath(new URL("..", import.meta.url));
const OUT = fileURLToPath(new URL("../test-results/", import.meta.url));
mkdirSync(OUT, { recursive: true });

function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const s = netServer();
    s.unref();
    s.on("error", rej);
    s.listen(0, "127.0.0.1", () => {
      const a = s.address();
      const port = typeof a === "object" && a ? a.port : 0;
      s.close(() => res(port));
    });
  });
}

let vite: ViteDevServer | undefined;
let base = "";

test.beforeAll(async () => {
  const port = await freePort();
  vite = await createServer({
    configFile: false,
    root: WEB,
    plugins: [react()],
    logLevel: "error",
    clearScreen: false,
    server: { host: "127.0.0.1", port, strictPort: true, hmr: false },
  });
  await vite.listen();
  base = `http://127.0.0.1:${port}`;
});

test.afterAll(async () => {
  await vite?.close();
});

async function show(page: Page, query: string): Promise<void> {
  await page.goto(`${base}/dev-part.html?${query}`);
  await page.waitForLoadState("networkidle");
}

const THEMES = ["dark", "light"] as const;

for (const theme of THEMES) {
  test(`DraftReview: repo draft (M3), ${theme}`, async ({ page }) => {
    await page.setViewportSize({ width: 720, height: 1000 });
    await show(page, `view=draft-repo&theme=${theme}`);
    const fx = page.getByTestId("fixture");
    await expect(fx.getByRole("region", { name: "Setup 1 · Vise" })).toBeVisible();
    await expect(fx.locator(".pv-drow")).toHaveCount(10);
    await expect(fx.locator(".pv-cite").first()).toContainText("README:12");
    await expect(fx.getByRole("region", { name: "Setup 2 · Flipped" }).locator(".pv-drow")).toHaveCount(7);
    await expect(fx.locator(".pv-drow", { hasText: "Touch off the top again" })).toContainText("my guess · rename");
    // the suggested answer shows, but nothing is answered until it's clicked
    const opts = fx.getByRole("radiogroup").getByRole("radio");
    await expect(opts).toHaveCount(3);
    for (const o of await opts.all()) await expect(o).toHaveAttribute("aria-checked", "false");
    await expect(fx.locator(".pv-opt.suggested")).toContainText("Yes, restore per setup");
    await fx.screenshot({ path: `${OUT}draft-repo-${theme}.png` });
  });

  test(`DraftReview: session draft (M4), ${theme}`, async ({ page }) => {
    await page.setViewportSize({ width: 720, height: 1000 });
    await show(page, `view=draft-session&theme=${theme}`);
    const fx = page.getByTestId("fixture");
    await expect(fx.locator(".pv-drow")).toHaveCount(8);
    await expect(fx.locator(".pv-cite").first()).toContainText("09:58");
    await expect(fx.getByRole("button", { name: "my guess · rename" })).toHaveCount(2);
    // the offset question waits on step 7; the shared-G54 question on setup 2's probe and cuts
    await expect(fx.locator(".pv-drow.waiting")).toHaveCount(4);
    await expect(fx.getByRole("radiogroup")).toHaveCount(2);
    await expect(fx).toContainText("Left out: 12 jog moves, a $# read");
    await fx.screenshot({ path: `${OUT}draft-session-${theme}.png` });
  });
}

test("DraftReview edits: rename a guess, reorder, delete, answer", async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 1000 });
  await show(page, "view=draft-session&theme=dark");
  const fx = page.getByTestId("fixture");
  const rows = fx.locator(".pv-drow");
  // rename the guessed flip step; it stops being a guess
  await fx.getByRole("button", { name: "my guess · rename" }).first().click();
  const input = fx.getByRole("textbox", { name: "Rename step 4" });
  await input.fill("Flip onto the soft jaws");
  await input.press("Enter");
  await expect(rows.nth(3)).toContainText("Flip onto the soft jaws");
  await expect(fx.getByRole("button", { name: "my guess · rename" })).toHaveCount(1);
  // move step 2 up, delete the last step
  await rows.nth(1).hover();
  await fx.getByRole("button", { name: "Move step 2 up" }).click();
  await expect(rows.nth(0)).toContainText("Corner probe");
  await rows.nth(7).hover();
  await fx.getByRole("button", { name: "Delete step 8" }).click();
  await expect(rows).toHaveCount(7);
  // answer the offset question (with no server here, the steps stay as they are)
  const measured = fx.getByRole("radio", { name: /I measured the part/ });
  await measured.click();
  await expect(measured).toHaveAttribute("aria-checked", "true");
  await expect(fx.locator(".pv-drow.waiting", { hasText: "Lower Z 0.15 mm" })).toHaveCount(0);
});

for (const theme of THEMES) {
  test(`DraftReview: "I measured the part" leaves blanks to fill in (${theme})`, async ({ page }) => {
    await page.setViewportSize({ width: 720, height: 1000 });
    await show(page, `view=draft-measured&theme=${theme}`);
    const fx = page.getByTestId("fixture");
    const row = fx.locator(".pv-drow", { hasText: "Measure thickness" });
    await expect(row).toHaveClass(/blanks/);
    await expect(row).toContainText("fill in the blanks below");
    await expect(row).toContainText("___ · expect ___");
    const where = row.getByRole("textbox", { name: "Step 7: what you measure" });
    const expectIn = row.getByRole("textbox", { name: "Step 7: expected value" });
    await expect(where).toHaveValue("");
    await expect(where).toHaveAttribute("placeholder", "what you measured before changing Z at 10:58");
    await expect(where).toHaveClass(/pv-blank/);
    await expect(expectIn).toHaveClass(/pv-blank/);
    await fx.screenshot({ path: `${OUT}draft-measure-blanks-${theme}.png` });
    if (theme === "light") return;
    // fill them in: the row stops asking, and the edit goes to the server as the whole draft
    await where.fill("thickness at the four corners, calipers");
    await where.press("Enter");
    await row.getByRole("textbox", { name: "Step 7: expected value" }).fill("6.00");
    await row.getByRole("textbox", { name: "Step 7: expected value" }).press("Enter");
    await expect(row).not.toHaveClass(/blanks/);
    await expect(row).toContainText("thickness at the four corners, calipers · expect 6 ± 0.02");
    const f = await page.evaluate(() => {
      const pv = (window as unknown as { __pv: { draft: (id: string) => { ops: { op: { kind: string; features?: unknown[] } }[] } } }).__pv;
      return pv.draft("draft_session_bracket").ops.find((o) => o.op.kind === "measure")?.op.features?.[0];
    });
    expect(f).toMatchObject({ name: "thickness", where: "thickness at the four corners, calipers", nominal: 6 });
    // a filled measurement can still be changed
    await row.getByRole("button", { name: "change the measurement" }).click();
    await expect(row.getByRole("textbox", { name: "Step 7: tolerance" })).toHaveValue("0.02");
  });
}

for (const theme of THEMES) {
  test(`Concept card with the open Part's names, ${theme}`, async ({ page }) => {
    await show(page, `view=concept&part=1&theme=${theme}`);
    const card = page.getByRole("dialog", { name: "How Parts work" });
    await expect(card).toBeVisible();
    await expect(card).toContainText("with menorah-insert");
    await expect(card.locator(".pv-diagram")).toContainText("Setup 1 · chuck");
    for (const term of ["Part", "Setup", "Step", "Run", "Piece and traveler"]) await expect(card.locator("dt", { hasText: new RegExp(`^${term}$`) })).toBeVisible();
    await expect(card.getByRole("button", { name: "Make one from today's session" })).toBeVisible();
    await expect(card.getByRole("button", { name: "Open a folder or repo" })).toBeVisible();
    // the overlay leaves the top bar (STOP) uncovered
    const top = await page.locator(".pv-concept-bg").boundingBox();
    expect(top?.y).toBeGreaterThanOrEqual(50);
    await page.screenshot({ path: `${OUT}concept-card-${theme}.png` });
  });
}

test("Concept card example (no Part open) and Escape closes", async ({ page }) => {
  await show(page, "view=concept&theme=dark");
  const card = page.getByRole("dialog", { name: "How Parts work" });
  await expect(card).toContainText("an example: a two-setup bracket");
  await page.screenshot({ path: `${OUT}concept-card-example-dark.png` });
  await page.keyboard.press("Escape");
  await expect(card).toBeHidden();
});

for (const theme of THEMES) {
  test(`Runs section on the demo run (M2), ${theme}`, async ({ page }) => {
    await page.setViewportSize({ width: 1180, height: 900 });
    await show(page, `view=runs&theme=${theme}&req=align`);
    const fx = page.getByTestId("fixture");
    const now = fx.getByRole("region", { name: "Now" });
    await expect(now).toContainText("piece 4");
    await expect(now).toContainText("Chuck bar straight");
    // the buttons are in the Now bar; the card keeps the error, the trend and a pointer
    await expect(now).toContainText("answer in the Now bar");
    await expect(fx.getByRole("region", { name: "Steps of this setup" }).locator(".pv-actor").first()).toHaveText(/Asks first/);
    await expect(fx.getByRole("button", { name: /^Piece 1, done/ })).toBeVisible();
    await page.screenshot({ path: `${OUT}part-runs-fixture-${theme}.png`, fullPage: true });
  });
}

test("Runs section, measure request, narrow host", async ({ page }) => {
  await page.setViewportSize({ width: 440, height: 900 });
  await show(page, "view=runs&theme=dark&req=measure&w=420");
  const fx = page.getByTestId("fixture");
  await expect(fx.getByRole("region", { name: "Now" }).getByRole("button", { name: "Submit" })).toBeVisible();
  await page.screenshot({ path: `${OUT}part-runs-fixture-narrow-dark.png`, fullPage: true });
});

test("Needs you: the run's open request is answerable from Overview", async ({ page }) => {
  await page.setViewportSize({ width: 1180, height: 900 });
  await show(page, "view=overview&theme=dark&req=measure");
  const needs = page.getByTestId("fixture").getByRole("region", { name: "Needs you" });
  await expect(needs).toContainText("piece 4");
  await expect(needs.getByRole("button", { name: "Submit" })).toBeVisible();
  await page.screenshot({ path: `${OUT}part-overview-needs-you-dark.png` });
});

test("Make one from today's session opens the sheet for the draft that comes back", async ({ page }) => {
  await show(page, "view=empty&theme=dark");
  const fx = page.getByTestId("fixture");
  await fx.getByRole("button", { name: "Make one from today's session" }).click();
  await expect(fx.getByRole("status")).toContainText("Reading today's session");
  // the server's answer arrives as a `draft` message
  await page.evaluate(() => {
    const pv = (window as unknown as { __pv: { message: (m: unknown) => void; drafts: { session: unknown } } }).__pv;
    pv.message({ type: "draft", draft: pv.drafts.session });
  });
  await expect(page.locator(".hp-sheet-probe")).toHaveText("draft sheet: draft_session_bracket");
  await expect(fx.getByRole("status")).toHaveCount(0);
});

test("No Part open: the teaching empty state", async ({ page }) => {
  for (const theme of THEMES) {
    await show(page, `view=empty&theme=${theme}`);
    const fx = page.getByTestId("fixture");
    await expect(fx).toContainText("Make the same part more than once?");
    await expect(fx.getByRole("button", { name: "Make one from today's session" })).toBeVisible();
    await fx.getByRole("button", { name: "Open a folder or repo" }).click();
    await expect(fx.getByRole("textbox", { name: /Git URL or folder/ })).toBeVisible();
    await page.screenshot({ path: `${OUT}part-empty-${theme}.png` });
  }
});

test("A Part with no steps: draft them, or start from scratch", async ({ page }) => {
  await page.setViewportSize({ width: 1180, height: 900 });
  for (const theme of THEMES) {
    await show(page, `view=steps&noproc=1&theme=${theme}`);
    const fx = page.getByTestId("fixture");
    await expect(fx.getByRole("heading", { name: "This Part has no steps yet" })).toBeVisible();
    await expect(fx).toContainText("the 3 G-code files in this Part");
    await expect(fx.getByRole("button", { name: "Draft steps from this Part's files" })).toBeVisible();
    await page.screenshot({ path: `${OUT}part-nosteps-${theme}.png` });
  }
  const fx = page.getByTestId("fixture");
  await fx.getByRole("button", { name: "Draft steps from this Part's files" }).click();
  await expect(fx.getByRole("status")).toContainText("Reading the Part's files");
  await fx.getByRole("button", { name: "Start from scratch" }).click();
  await expect(fx.getByRole("region", { name: "Setup 1" })).toBeVisible();
  await expect(fx.getByRole("region", { name: "Save steps" })).toContainText("New steps, not saved yet");
  // saving with no steps is stopped before anything is sent, with the reason
  await fx.getByRole("button", { name: "Save steps" }).click();
  await expect(fx.getByRole("alert")).toContainText("Add at least one step before saving.");
  // the kind picker, in plain words
  await fx.getByRole("button", { name: "+ Add a step to Setup 1" }).click();
  const menu = page.getByRole("menu", { name: "Kind of step" });
  await expect(menu.getByRole("menuitem")).toHaveText([/^Run a G-code file/, /^Probe/, /^Checklist \(you do it\)/, /^Measure \(you type a value\)/, /^Change an offset/, /^Align \(iterative\)/, /^Check \(yes\/no\)/]);
  await page.screenshot({ path: `${OUT}part-kind-picker-light.png` });
  await menu.getByRole("menuitem", { name: /^Run a G-code file/ }).click();
  await expect(fx.locator(".pv-row.open").getByRole("combobox").nth(2)).toHaveValue("gcode/menorah-setup1-dish-hole.nc");
  await expect(fx.locator(".pv-row")).toHaveCount(1);
});
