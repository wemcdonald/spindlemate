import { expect, test, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { PublicSettings } from "@spindlemate/protocol";

/**
 * Settings is its own page from the gear in the top bar: section list + one section, STOP always
 * on screen, the panes kept underneath. The e2e server has no AI key and a dead Anthropic address,
 * so the model list falls back to the known models and the connection test fails (nothing billed).
 */

const OUT = fileURLToPath(new URL("../test-results/", import.meta.url));
mkdirSync(OUT, { recursive: true });
const base = (): string => {
  const u = process.env["E2E_BASE_URL"];
  if (!u) throw new Error("E2E_BASE_URL not set (global setup failed?)");
  return u;
};

async function open(page: Page, theme: "dark" | "light" = "dark"): Promise<void> {
  await page.addInitScript((t) => {
    try {
      localStorage.setItem("z1.ui.v1", JSON.stringify({ theme: t }));
    } catch {
      /* ignore */
    }
  }, theme);
  await page.goto(base());
  // the phone has no Live pill while something waits: its state chip says the link is live instead
  await expect(page.locator(".live-pill", { hasText: /Live/ }).or(page.locator(".nowbar.phone .stateband:not(.tone-off):not(.is-stale)")).first()).toBeVisible({ timeout: 20000 });
}

const aiNow = async (page: Page) => ((await (await page.request.get(`${base()}/api/settings`)).json()) as PublicSettings).ai;

test("the gear opens Settings in place of the panes; STOP stays; Back returns with the copilot draft kept", async ({ page }) => {
  await open(page);
  await page.getByRole("textbox", { name: "Message the copilot" }).fill("half-typed question");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const settings = page.getByRole("main", { name: "Settings" });
  await expect(settings.getByRole("heading", { name: "Copilot", level: 1 })).toBeVisible();
  const nav = settings.getByRole("navigation", { name: "Settings sections" });
  await expect(nav.getByRole("button", { name: /^Copilot/ })).toHaveAttribute("aria-current", "page");
  await expect(nav.getByRole("button", { name: /^Copilot/ })).toContainText("no key");
  await expect(nav.getByRole("button", { name: /^Access/ })).toContainText("no password");
  await expect(page.locator(".top .stop")).toBeVisible();
  await expect(page.locator(".top .stop")).toBeEnabled();
  await expect(page.getByRole("button", { name: "Settings", exact: true })).toHaveAttribute("aria-pressed", "true");
  // the panes are hidden, not gone
  await expect(page.getByRole("textbox", { name: "Message the copilot" })).toBeHidden();
  await settings.getByRole("button", { name: /Back to the machine/ }).click();
  await expect(page.getByRole("textbox", { name: "Message the copilot" })).toHaveValue("half-typed question");
});

test("Copilot section: provider, models (the known ones offline), thinking, key source, a failed test in plain words", async ({ page }) => {
  await open(page);
  const before = await aiNow(page);
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const settings = page.getByRole("main", { name: "Settings" });
  await expect(settings.getByRole("radiogroup", { name: "Provider" }).getByRole("radio", { name: /^Anthropic/ })).toHaveAttribute("aria-checked", "true");
  const models = settings.getByRole("radiogroup", { name: "Model" });
  await expect(models).toContainText("Couldn't ask Anthropic for its models");
  // the tiers to follow, newest of each, then one specific model from the list
  await expect(models.getByRole("radio", { name: /^Newest Opus/ })).toHaveAttribute("aria-checked", "true");
  await expect(models.getByRole("radio", { name: /^Newest Opus/ })).toContainText("now Claude Opus 5.5");
  await expect(models.getByRole("radio", { name: /^Newest/ })).toHaveCount(4);
  await expect(models.getByRole("radio", { name: "A specific model" })).toHaveAttribute("aria-checked", "false");
  await expect(settings.getByRole("group", { name: "API key" })).toContainText("No API key yet");
  // every provider is a row with its status; the chosen one is open in place
  await expect(settings.getByRole("radiogroup", { name: "Provider" }).getByRole("radio", { name: /^(Anthropic|OpenAI|Google|xAI|OpenRouter|Custom)/ })).toHaveCount(6);
  await expect(settings.getByRole("group", { name: "Anthropic settings" })).toBeVisible();
  await expect(settings.getByRole("radiogroup", { name: "Thinking" }).getByRole("radio", { name: /Medium · default/ })).toHaveAttribute("aria-checked", "true");
  await page.waitForTimeout(300);
  await page.screenshot({ path: `${OUT}settings-copilot-dark.png` });
  await page.screenshot({ path: `${OUT}settings-copilot-full-dark.png`, fullPage: true });

  await settings.getByRole("button", { name: "Test the connection" }).click();
  await expect(settings.getByRole("status")).toContainText(/^Didn't work: /, { timeout: 20000 });

  try {
    // a draft: nothing saves until Save
    await models.getByRole("radio", { name: /^Newest Sonnet/ }).click();
    await settings.getByRole("radiogroup", { name: "Thinking" }).getByRole("radio", { name: /^High/ }).click();
    const bar = settings.getByRole("region", { name: "Unsaved copilot settings" });
    await expect(bar).toBeVisible();
    expect((await aiNow(page)).model).toBe(before.model);
    await page.screenshot({ path: `${OUT}settings-copilot-unsaved-dark.png` });
    await bar.getByRole("button", { name: "Save" }).click();
    await expect(bar).toBeHidden();
    await expect.poll(async () => (await aiNow(page)).model).toBe("tier:sonnet");
    expect((await aiNow(page)).resolvedModel).toBe("claude-sonnet-5-5");
    expect((await aiNow(page)).effort).toBe("high");
    // Undo drops a draft
    await models.getByRole("radio", { name: /^Newest Haiku/ }).click();
    await bar.getByRole("button", { name: "Undo" }).click();
    await expect(models.getByRole("radio", { name: /^Newest Sonnet/ })).toHaveAttribute("aria-checked", "true");
    // a pinned model, from the list
    await models.getByRole("combobox", { name: "Specific model" }).selectOption("claude-haiku-5-5");
    await expect(models.getByRole("radio", { name: "A specific model" })).toHaveAttribute("aria-checked", "true");
    await bar.getByRole("button", { name: "Undo" }).click();
    // switching provider and back brings each provider's own settings back
    const prov = settings.getByRole("radiogroup", { name: "Provider" });
    await prov.getByRole("radio", { name: /^Google/ }).click();
    await expect(models.getByRole("radio", { name: /^Newest Pro/ })).toHaveAttribute("aria-checked", "true");
    await prov.getByRole("radio", { name: /^Anthropic/ }).click();
    await expect(bar).toBeHidden();
  } finally {
    await page.request.put(`${base()}/api/settings/ai`, { data: { provider: before.provider, model: before.model, baseUrl: before.baseUrl, effort: null } });
  }
});

test("plan approval sits under Copilot → Safety, for every plan; the side tabs don't hold Settings", async ({ page }) => {
  await open(page, "light");
  await expect(page.getByRole("tablist", { name: "Panels" }).getByRole("tab")).toHaveText(["Files", "Console", "Journal", "Tools", "Probe", "Camera"]);
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const settings = page.getByRole("main", { name: "Settings" });
  await settings.getByRole("navigation", { name: "Settings sections" }).getByRole("button", { name: /^Safety/ }).click();
  await expect(settings.getByRole("heading", { name: "Safety", level: 1 })).toBeVisible();
  await expect(settings.getByRole("radiogroup", { name: "Approving plans" })).toHaveCount(0);
  await expect(settings).toContainText("are under Copilot → Safety");
  await expect(settings.getByRole("radiogroup", { name: "Model" })).toHaveCount(0);
  await page.screenshot({ path: `${OUT}settings-safety-light.png` });
  await settings.getByRole("navigation", { name: "Settings sections" }).getByRole("button", { name: /^Copilot/ }).click();
  const approve = settings.getByRole("radiogroup", { name: "Approving plans" });
  await expect(approve.getByRole("radio")).toHaveCount(3);
  await expect(settings).toContainText("Every plan: the copilot's, an MCP client's, routines and run steps.");
  // the palette reaches sections too
  await page.keyboard.press("ControlOrMeta+k");
  await page.locator(".palette input").fill("Settings: Access");
  await page.keyboard.press("Enter");
  await expect(settings.getByRole("heading", { name: "Access", level: 1 })).toBeVisible();
});

test("phone: Settings (in the ⋯ menu) opens the list of sections, then a section; STOP stays on top", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await open(page);
  await page.getByRole("button", { name: "Machine, search and settings" }).click();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const settings = page.getByRole("main", { name: "Settings" });
  await expect(settings.getByRole("heading", { name: "Settings" })).toBeVisible();
  await expect(page.locator(".nowbar.phone .lstop")).toBeVisible();
  await page.screenshot({ path: `${OUT}settings-phone-list-dark.png` });
  await settings.getByRole("button", { name: /^Copilot/ }).click();
  await expect(settings.getByRole("heading", { name: "Copilot", level: 1 })).toBeVisible();
  await expect(page.locator(".nowbar.phone .lstop")).toBeVisible();
  const width = await page.evaluate(() => document.documentElement.scrollWidth);
  expect(width).toBeLessThanOrEqual(390);
  await page.screenshot({ path: `${OUT}settings-phone-copilot-dark.png` });
  await settings.getByRole("button", { name: /^Settings$/ }).click();
  await settings.getByRole("button", { name: /Back to the machine/ }).click();
  await expect(page.getByRole("button", { name: /^Show sections/ })).toBeVisible();
});

test("Camera: the stream size is read from the Z1's config.txt and saved back to it", async ({ page }) => {
  await open(page);
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const settings = page.getByRole("main", { name: "Settings" });
  await settings.getByRole("navigation", { name: "Settings sections" }).getByRole("button", { name: /^Camera/ }).click();
  await expect(settings.getByRole("heading", { name: "Camera", level: 1 })).toBeVisible();
  await expect(settings).toContainText("Now 800×600 (SVGA)");
  const size = settings.getByRole("combobox", { name: "Video stream size" });
  await expect(size.locator("option")).toHaveText(["640×480 (VGA)", "800×600 (SVGA) · Z1 default", "1024×768 (XGA)", "1280×720 (HD)"]);
  const saveBtn = settings.getByRole("button", { name: "Save on the Z1" });
  await expect(saveBtn).toBeDisabled(); // nothing changed yet
  await size.selectOption("13");
  await saveBtn.click();
  await expect(settings).toContainText("Set to 1280×720 (HD). The old value (800×600 (SVGA)) is kept on the server.");
  await expect(settings).toContainText("Now 1280×720 (HD)");
  await page.screenshot({ path: `${OUT}settings-camera.png` });
  const back = (await (await page.request.get(`${base()}/api/machine-config?key=mainboard.video_stream_framesize`)).json()) as { values: { value: string }[] };
  expect(back.values[0]?.value).toBe("13");
  // Undo puts the old value back (and leaves the fake as the other tests expect it)
  await settings.getByRole("button", { name: "Undo (back to 800×600 (SVGA))" }).click();
  await expect(settings).toContainText("Back to 800×600 (SVGA).");
  await expect(settings.getByRole("button", { name: /^Undo/ })).toHaveCount(0);
});

test("Copilot → Safety → Code in Parts: ask before running, network and push are saved at once", async ({ page }) => {
  await open(page, "dark");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const settings = page.getByRole("main", { name: "Settings" });
  await settings.getByRole("navigation", { name: "Settings sections" }).getByRole("button", { name: /^Copilot/ }).click();
  const sec = settings.getByRole("group", { name: "Code in Parts" });
  await expect(sec.getByRole("checkbox", { name: /Edits and runs code in Parts/ })).toBeChecked();
  const features = async () => ((await (await page.request.get(`${base()}/api/settings`)).json()) as PublicSettings).features;
  const before = await features();
  await sec.getByRole("radiogroup", { name: "Ask before running a command" }).getByRole("radio", { name: /^Always/ }).check();
  await expect(sec).toContainText("Only code it changed");
  await expect.poll(async () => (await features()).codeAsk).toBe("always");
  await sec.getByRole("checkbox", { name: /Code can use the network/ }).uncheck();
  await expect.poll(async () => (await features()).codeNetwork).toBe(false);
  await sec.getByRole("radiogroup", { name: "Pushing commits" }).getByRole("radio", { name: /^Don't push/ }).check();
  await expect.poll(async () => (await features()).codePush).toBe("off");
  await sec.scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${OUT}settings-safety-copilot-dark.png` });
  await page.request.put(`${base()}/api/settings/features`, { data: before });
});
