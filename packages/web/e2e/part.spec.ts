import { expect, test, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * The Part view on the e2e stack (fake-z1 + server, the demo menorah-insert Part): every section
 * in both themes, adding a step and seeing it saved to process.yaml, and a server problem shown
 * next to the step that caused it. (The no-Part empty state is in part-fixtures.spec.ts: the shell
 * only shows the Part view while a Part is open.)
 *
 * Opens the demo Part, then the Part side tab (palette → "Open Part"), enlarged; selectors inside
 * the view are its own (`.pv`, the "Part sections" tabs), not the shell's.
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
  }, { theme, layout: { wi: 330, wr: 640, rc: 0.36, peekInstrument: true, peekCopilot: false, peekOther: false, tab: "journal" } });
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
  const pv = page.locator(".pv").first();
  // Right after a reload the parts list may not have arrived yet, so "Open Part" can miss: retry.
  for (let i = 0; i < 3; i++) {
    await palette(page, "Open Part");
    await palette(page, "Focus Panels");
    if (await pv.isVisible().catch(() => false)) break;
    await page.waitForTimeout(500);
  }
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
    await wsSend([{ type: "partOpen", partId: id }]);
  });

  test.afterAll(async () => {
    await wsSend([{ type: "partOpen", partId: undefined }]);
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
      await pv.getByRole("button", { name: /^Probe the bar axis and X0/ }).click();
      await expect(pv.getByText("Probe moves (run in order")).toBeVisible();
      await shotOpenStep(page, `${OUT}part-step-probe-${theme}.png`);
      await pv.getByRole("button", { name: /^Probe the bar axis and X0/ }).click();
      // the adjust step: the expression helper lists values from earlier steps
      await pv.getByRole("button", { name: /^Set the finish allowance/ }).click();
      await expect(pv.locator(".pv-valchip", { hasText: "op60.stem_d" })).toBeVisible();
      await expect(pv.locator(".pv-ref").first()).toContainText("stem_d from B5, Measure the rough stem");
      await shotOpenStep(page, `${OUT}part-step-adjust-${theme}.png`);
      await pv.getByRole("button", { name: /^Set the finish allowance/ }).click();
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
    await pv.getByRole("button", { name: "Delete B8" }).click();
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
    await expect(form.locator(".pv-ref.bad")).toContainText("op60 is B5, which comes later");
    await pv.getByRole("button", { name: "Save steps" }).click();
    const problems = form.locator(".pv-problems");
    await expect(problems).toContainText("The change to G54.Z uses op60.stem_d, but op60 is B5, which comes later. A step can only use values from steps before it.", { timeout: 10000 });
    await expect(pv.getByRole("region", { name: "Save steps" })).toContainText("1 problem to fix");
    await shotOpenStep(page, `${OUT}part-step-problem-dark.png`);
    await pv.getByRole("button", { name: "Revert" }).click();
    await expect(pv.locator(".pv-row")).toHaveCount(8);
    expect((await processYaml(id)).includes("op60.stem_d * 0.5")).toBe(false);
  });
  test("a step that sets the setup's work origin: Steps editor, Now bar buttons for that origin, readout warning", async ({ page }) => {
    await open(page, "dark");
    let pv = await openPartView(page);
    await section(page, "Steps");
    const bar = pv.getByRole("region", { name: "Save steps" });
    await expect(bar).toContainText(/Saved · v\d+/);
    const v0 = Number(/v(\d+)/.exec((await bar.textContent()) ?? "")?.[1]);
    // op20 (a checklist in setup 2, the rotary, work origin 2 / G55): Will sets X and Y there
    await pv.getByRole("button", { name: /^Move the bar to the rotary chuck/ }).click();
    const sets = pv.getByRole("group", { name: "Sets the work origin" });
    await expect(sets).toContainText("Work origin 2 (G55)");
    await sets.getByRole("checkbox", { name: "X" }).check();
    await sets.getByRole("checkbox", { name: "Y" }).check();
    await pv.getByRole("button", { name: "Save steps" }).click();
    await expect(bar).toContainText(`Saved · v${v0 + 1}`, { timeout: 10000 });
    expect(await processYaml(id)).toMatch(/setsOrigin:\n\s+- x\n\s+- y/);

    // a run at that step, with work origin 1 (G54) active
    await wsSend([{ type: "command", line: "G54" }, { type: "command", line: "$G" }, { type: "runCreate", processId: `${id}:main`, quantity: 1, order: "piece_major", name: "e2e origin", startAt: { opId: "op20", earlier: "skipped" } }]);
    const nowbar = page.getByRole("region", { name: "Now bar" });
    await expect(nowbar).toContainText("Sets Work origin 2 (G55): X not set · Y not set", { timeout: 10000 });
    // the Part view collapses the Instrument pane: open it to see the readout
    const collapsed = page.getByRole("region", { name: "Instrument (collapsed)" });
    if (await collapsed.isVisible()) await collapsed.getByRole("button").first().click();
    const mismatch = page.locator(".wo-mismatch");
    await expect(mismatch).toContainText("uses Work origin 2");
    await expect(mismatch.getByRole("button", { name: "Use G55" })).toBeVisible();
    await expect(page.getByRole("button", { name: /^Zero Z: set Work origin 2 \(G55\) Z to 0 here$/ })).toBeVisible();
    await page.screenshot({ path: `${OUT}origin-step-dark.png` });
    // the step's button writes G55 (switching to it), not the active G54
    await nowbar.getByRole("button", { name: "Set G55 X0 Y0 here…" }).click();
    await nowbar.getByRole("button", { name: "Yes" }).click();
    await expect(nowbar).toContainText("X ✓ · Y ✓", { timeout: 10000 });
    await expect(nowbar.getByRole("button", { name: "Done", exact: true })).toBeVisible();
    await expect(mismatch).toBeHidden();
    await page.screenshot({ path: `${OUT}origin-step-set-dark.png` });

    // put things back for the other specs: end the run, untick, save, G54 active
    const runs = (await (await fetch(`${base()}/api/runs`)).json()) as { id: string; name: string }[];
    const run = runs.find((r) => r.name === "e2e origin");
    await wsSend([...(run ? [{ type: "runAbort", runId: run.id }] : []), { type: "command", line: "G54" }, { type: "command", line: "$G" }]);
    pv = await openPartView(page);
    await section(page, "Steps");
    if (!(await pv.getByRole("group", { name: "Sets the work origin" }).isVisible())) await pv.getByRole("button", { name: /^Move the bar to the rotary chuck/ }).click();
    await pv.getByRole("group", { name: "Sets the work origin" }).getByRole("checkbox", { name: "X" }).uncheck();
    await pv.getByRole("group", { name: "Sets the work origin" }).getByRole("checkbox", { name: "Y" }).uncheck();
    await pv.getByRole("button", { name: "Save steps" }).click();
    await expect(pv.getByRole("region", { name: "Save steps" })).toContainText(`Saved · v${v0 + 2}`, { timeout: 10000 });
    expect((await processYaml(id)).includes("setsOrigin")).toBe(false);
  });
});
