import { expect, test, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * The Part view on the e2e stack (fake-z1 + server, the demo menorah-insert Part): the teaching
 * empty state, every section in both themes, adding a step and seeing it saved to process.yaml,
 * and a server problem shown next to the step that caused it.
 *
 * Opens the Part view the way it's reachable today (palette → "Open Part"); selectors inside the
 * view are its own (`.pv`, the "Part sections" tabs), not the shell's tab bar.
 */

const OUT = fileURLToPath(new URL("../test-results/", import.meta.url));
mkdirSync(OUT, { recursive: true });
const base = (): string => {
  const u = process.env["E2E_BASE_URL"];
  if (!u) throw new Error("E2E_BASE_URL not set (global setup failed?)");
  return u;
};

type WsMsg = { type: string; [k: string]: unknown };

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

async function processYaml(id: string): Promise<string> {
  const r = await fetch(`${base()}/api/parts/${id}/file?path=process.yaml`);
  return r.text();
}

async function open(page: Page, theme: "dark" | "light"): Promise<void> {
  await page.addInitScript((v) => {
    try {
      localStorage.setItem("z1.ui.v1", JSON.stringify(v));
    } catch {
      /* ignore */
    }
  }, { theme, preset: "inspect" });
  await page.goto(base());
  await expect(page.locator(".live-pill")).toContainText(/Live/, { timeout: 20000 });
}

async function palette(page: Page, text: string): Promise<void> {
  await page.keyboard.press("ControlOrMeta+k");
  await page.locator(".palette input").fill(text);
  await page.keyboard.press("Enter");
}

/** The Part view, as big as the layout allows. */
async function openPartView(page: Page): Promise<ReturnType<Page["locator"]>> {
  await palette(page, "Open Part");
  await palette(page, "Focus Tools");
  const pv = page.locator(".pv").first();
  await expect(pv).toBeVisible();
  return pv;
}

/** Scroll the open step's form to the top of the view, then screenshot the page. */
async function shotOpenStep(page: Page, path: string): Promise<void> {
  await page.locator(".pv-row.open").evaluate((el) => el.scrollIntoView({ block: "start" }));
  await page.waitForTimeout(150);
  await page.screenshot({ path });
}

async function section(page: Page, name: "Overview" | "Steps" | "Setups" | "Runs"): Promise<void> {
  await page.getByRole("tablist", { name: "Part sections" }).getByRole("tab", { name: new RegExp(`^${name}`) }).click();
}

test.describe.serial("Part view", () => {
  let id = "";
  let before = "";

  test.beforeAll(async () => {
    id = await demoId();
    before = await processYaml(id);
    await wsSend([{ type: "partOpen", partId: undefined }]);
  });

  test.afterAll(async () => {
    await wsSend([{ type: "partOpen", partId: undefined }]);
  });

  for (const theme of ["dark", "light"] as const) {
    test(`no Part open: what a Part is, and the ways in (${theme})`, async ({ page }) => {
      await open(page, theme);
      const pv = await openPartView(page);
      await expect(pv).toContainText("Make the same part more than once?");
      await expect(pv.getByRole("button", { name: "Make one from today's session" })).toBeVisible();
      await expect(pv.getByRole("button", { name: "What's a Part?" })).toBeVisible();
      await page.waitForTimeout(300);
      await page.screenshot({ path: `${OUT}part-none-${theme}.png` });
    });
  }

  test("open the demo Part from the empty state", async ({ page }) => {
    await open(page, "dark");
    const pv = await openPartView(page);
    await pv.getByRole("button", { name: /Menorah insert/ }).click();
    await expect(pv.locator(".pv-title h2")).toHaveText("Menorah insert", { timeout: 10000 });
  });

  for (const theme of ["dark", "light"] as const) {
    test(`every section (${theme})`, async ({ page }) => {
      await open(page, theme);
      const pv = await openPartView(page);
      await expect(pv.locator(".pv-title h2")).toHaveText("Menorah insert", { timeout: 10000 });
      await expect(pv).toContainText("8 steps in 2 setups");
      await page.waitForTimeout(800);
      await page.screenshot({ path: `${OUT}part-overview-${theme}.png` });
      await section(page, "Steps");
      await expect(pv.locator(".pv-row")).toHaveCount(8);
      await expect(pv.getByRole("region", { name: "Setup 2: rotary chuck" }).locator(".pv-actor").first()).toHaveText("You");
      await page.screenshot({ path: `${OUT}part-steps-${theme}.png` });
      // a probe step opened: routine settings, outputs read back in plain words
      await pv.getByRole("button", { name: /Probe the bar axis and X0/ }).click();
      await expect(pv.getByText("Probe moves (run in order")).toBeVisible();
      await shotOpenStep(page, `${OUT}part-step-probe-${theme}.png`);
      await pv.getByRole("button", { name: /Probe the bar axis and X0/ }).click();
      // the adjust step: the expression helper lists values from earlier steps
      await pv.getByRole("button", { name: /Set the finish allowance/ }).click();
      await expect(pv.locator(".pv-valchip", { hasText: "op60.stem_d" })).toBeVisible();
      await expect(pv.locator(".pv-ref").first()).toContainText("stem_d from step 6");
      await shotOpenStep(page, `${OUT}part-step-adjust-${theme}.png`);
      await pv.getByRole("button", { name: /Set the finish allowance/ }).click();
      await section(page, "Setups");
      await expect(pv.getByRole("textbox", { name: "Setup name" })).toHaveCount(2);
      await page.screenshot({ path: `${OUT}part-setups-${theme}.png` });
      await section(page, "Runs");
      await expect(pv.getByRole("heading", { name: "No runs yet" })).toBeVisible();
      await page.screenshot({ path: `${OUT}part-runs-${theme}.png` });
    });
  }

  test("add a step, save, and it's in process.yaml after a reload", async ({ page }) => {
    await open(page, "dark");
    let pv = await openPartView(page);
    await section(page, "Steps");
    const bar = pv.getByRole("region", { name: "Save steps" });
    await expect(bar).toContainText(/Saved · v\d+/);
    const v0 = Number(/v(\d+)/.exec((await bar.textContent()) ?? "")?.[1]);
    await pv.getByRole("button", { name: "+ Add a step to Setup 2: rotary chuck" }).click();
    await page.getByRole("menu", { name: "Kind of step" }).getByRole("menuitem", { name: /Checklist \(you do it\)/ }).click();
    const form = pv.locator(".pv-row.open");
    await form.getByRole("textbox", { name: "Step name" }).fill("Deburr and inspect the stem");
    await form.getByRole("textbox", { name: "Checklist item 1" }).fill("Deburr the stem edge");
    await form.getByRole("textbox", { name: "Checklist item 1" }).press("Enter");
    await form.getByRole("textbox", { name: "Checklist item 2" }).fill("Check the stem for chatter marks");
    await expect(pv.getByRole("region", { name: "Save steps" })).toContainText("Unsaved changes");
    await pv.getByRole("button", { name: "Save steps" }).click();
    await expect(bar).toContainText(`Saved · v${v0 + 1}`, { timeout: 10000 });
    await page.screenshot({ path: `${OUT}part-step-saved-dark.png` });
    expect(await processYaml(id)).toMatch(/title: Deburr and inspect the stem[\s\S]*- Check the stem for chatter marks/);

    await page.reload();
    await expect(page.locator(".live-pill")).toContainText(/Live/, { timeout: 20000 });
    pv = await openPartView(page);
    await section(page, "Steps");
    await expect(pv.locator(".pv-row")).toHaveCount(9);
    await expect(pv.locator(".pv-row").nth(8)).toContainText("Deburr and inspect the stem");

    // put the demo back the way it was (other specs use it): delete the step and save
    await pv.locator(".pv-row").nth(8).hover();
    await pv.getByRole("button", { name: "Delete step 9" }).click();
    await pv.getByRole("button", { name: "Save steps" }).click();
    await expect(pv.getByRole("region", { name: "Save steps" })).toContainText(`Saved · v${v0 + 2}`, { timeout: 10000 });
    const after = await processYaml(id);
    expect(after.includes("Deburr and inspect the stem")).toBe(false);
    // same eight steps as the hand-written demo (the file is now in the canonical form)
    const ids = (t: string) => [...t.matchAll(/^\s*- id: (op\d+)$/gm)].map((m) => m[1]);
    expect(ids(before)).toHaveLength(8);
    expect(ids(after)).toEqual(ids(before));
  });

  test("a problem the server finds shows next to the step that caused it", async ({ page }) => {
    await open(page, "dark");
    const pv = await openPartView(page);
    await section(page, "Steps");
    // an offset change in setup 1 that uses a measurement from setup 2 (a later step)
    await pv.getByRole("button", { name: "+ Add a step to Setup 1: vise, dish + hole" }).click();
    await page.getByRole("menu", { name: "Kind of step" }).getByRole("menuitem", { name: /Change an offset/ }).click();
    const form = pv.locator(".pv-row.open");
    await form.getByRole("textbox", { name: "How to work it out" }).fill("op60.stem_d * 0.5");
    await expect(form.locator(".pv-ref.bad")).toContainText("op60 is step 7, which comes later");
    await pv.getByRole("button", { name: "Save steps" }).click();
    const problems = form.locator(".pv-problems");
    await expect(problems).toContainText("The change to G54.Z uses op60.stem_d, but op60 is step 7, which comes later. A step can only use values from steps before it.", { timeout: 10000 });
    await expect(pv.getByRole("region", { name: "Save steps" })).toContainText("1 problem to fix");
    await shotOpenStep(page, `${OUT}part-step-problem-dark.png`);
    await pv.getByRole("button", { name: "Revert" }).click();
    await expect(pv.locator(".pv-row")).toHaveCount(8);
    expect((await processYaml(id)).includes("op60.stem_d * 0.5")).toBe(false);
  });
});
