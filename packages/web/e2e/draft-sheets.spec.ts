import { expect, test, type Page, type WebSocketRoute } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { startStack, type Stack } from "./stack.ts";

/**
 * The draft sheets (M3 New Part from a repo, M4 Save today as steps) on their own stack (fake-z1
 * + the real server, fresh DB and parts dir), so the files played and Parts made here don't leak
 * into the other specs. Also the job strip's "Open a Part…" menu and its two ways to make a Part.
 *
 * (a) A local git repo (the bracket fixture) opened through the menu with a file:// URL, its
 *     repo_without_process suggestion, the M3 sheet, answer the question, save, see the steps.
 * (b) A small file played twice on fake-z1 (a hand-typed Z offset in between), the file_repeat
 *     suggestion, the M4 sheet, change the span, answer the question, name it, save, the new Part.
 * Screenshots go to packages/web/test-results/.
 */

const OUT = fileURLToPath(new URL("../test-results/", import.meta.url));
mkdirSync(OUT, { recursive: true });
const FIXTURE = fileURLToPath(new URL("../../server/test/fixtures/repo-bracket", import.meta.url));

const POCKET = `(e2e pocket: a 30 x 20 pocket, 1 mm deep)
G21 G90 G54
T1 M6
S12000 M3
G0 Z5
G0 X0 Y0
G1 Z-1 F300
G1 X30 F800
G1 Y20
G1 X0
G1 Y0
G0 Z5
M5
M30
`;

let stack: Stack | undefined;
let repoDir = "";
const base = (): string => {
  if (!stack) throw new Error("stack not started");
  return stack.baseUrl;
};

type WsMsg = { type: string; [k: string]: unknown };

/** A socket of the test's own, to drive the machine the way the UI would. */
async function machine(): Promise<{ send: (m: object) => void; wait: (pred: (m: WsMsg) => boolean, ms?: number, what?: string) => Promise<WsMsg>; close: () => void }> {
  const ws = new WebSocket(`${base().replace("http", "ws")}/ws`);
  const seen: WsMsg[] = [];
  const waiters: { pred: (m: WsMsg) => boolean; res: (m: WsMsg) => void }[] = [];
  ws.onmessage = (e) => {
    const m = JSON.parse(String(e.data)) as WsMsg;
    seen.push(m);
    for (const w of [...waiters]) {
      if (w.pred(m)) {
        waiters.splice(waiters.indexOf(w), 1);
        w.res(m);
      }
    }
  };
  await new Promise<void>((res, rej) => {
    ws.onopen = () => res();
    ws.onerror = () => rej(new Error("ws error"));
  });
  return {
    send: (m) => ws.send(JSON.stringify(m)),
    wait: (pred, ms = 20000, what = "a message") =>
      new Promise<WsMsg>((res, rej) => {
        const t = setTimeout(() => rej(new Error(`timed out waiting for ${what}`)), ms);
        waiters.push({
          pred,
          res: (m) => {
            clearTimeout(t);
            res(m);
          },
        });
      }),
    close: () => ws.close(),
  };
}

/** Route the app's socket through the test: record what it sends, and allow injecting server messages. */
async function tapSocket(page: Page): Promise<{ sent: WsMsg[]; recv: WsMsg[]; inject: (m: object) => void }> {
  const sent: WsMsg[] = [];
  const recv: WsMsg[] = [];
  let route: WebSocketRoute | undefined;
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
    server.onMessage((m) => {
      try {
        recv.push(JSON.parse(String(m)) as WsMsg);
      } catch {
        /* binary */
      }
      ws.send(m);
    });
  });
  return { sent, recv, inject: (m) => route?.send(JSON.stringify(m)) };
}

async function open(page: Page, opts: { theme: "dark" | "light" }): Promise<void> {
  await page.addInitScript((v) => {
    try {
      localStorage.setItem("z1.ui.v1", JSON.stringify(v));
    } catch {
      /* ignore */
    }
  }, { theme: opts.theme });
  await page.goto(base());
  await expect(page.locator(".live-pill")).toContainText(/Live/, { timeout: 20000 });
}

const strip = (page: Page) => page.getByRole("region", { name: "Now bar" });
const sheet = (page: Page) => page.getByRole("dialog", { name: "Draft steps" });

/** Press the suggestion button `label`, putting newer suggestions aside ("Not now") until it shows. */
async function actOnSuggestion(page: Page, label: string): Promise<void> {
  for (let i = 0; i < 4; i++) {
    const bulb = page.getByRole("button", { name: /^Suggestions \(\d+\)$/ });
    await expect(bulb).toBeVisible({ timeout: 20000 });
    await bulb.click();
    const pop = page.getByRole("dialog", { name: "Suggestion" });
    const btn = pop.getByRole("button", { name: label });
    if (await btn.isVisible().catch(() => false)) {
      await btn.click();
      return;
    }
    await pop.getByRole("button", { name: "Not now" }).click();
  }
  throw new Error(`no suggestion with "${label}"`);
}

/** Toggle the theme and screenshot in light, then back to dark. */
async function lightShot(page: Page, path: string): Promise<void> {
  await page.getByRole("button", { name: "Switch to light theme" }).click();
  await page.waitForTimeout(150);
  await page.screenshot({ path });
  await page.getByRole("button", { name: "Switch to dark theme" }).click();
}

test.describe.serial("draft sheets", () => {
  test.beforeAll(async () => {
    test.setTimeout(120_000);
    stack = await startStack();
    // the bracket fixture as a real git repo, opened by URL like any other
    repoDir = mkdtempSync(join(tmpdir(), "z1-e2e-repo-"));
    const src = join(repoDir, "repo-bracket");
    cpSync(FIXTURE, src, { recursive: true });
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=e2e", "-c", "user.email=e2e@localhost", "-c", "commit.gpgsign=false", ...args], { cwd: src, stdio: "pipe" });
    git("init", "-q", "-b", "main");
    git("add", "-A");
    git("commit", "-q", "-m", "CAM output");
  });

  test.afterAll(async () => {
    await stack?.stop();
    if (repoDir) rmSync(repoDir, { recursive: true, force: true });
  });

  test("job strip: Open a Part… lists Parts and says what one is for; today's session with nothing in it says so; Escape closes without a feed hold", async ({ page }) => {
    const tap = await tapSocket(page);
    await open(page, { theme: "dark" });
    await expect(strip(page)).toContainText("No file loaded");
    await strip(page).getByRole("button", { name: /Open a Part/ }).click();
    const menu = page.getByRole("menu", { name: "Parts" });
    await expect(menu).toContainText("Make the same part more than once?");
    await expect(menu.getByRole("menuitem", { name: "Make one from today's session" })).toBeVisible();
    await expect(menu.getByRole("menuitem", { name: "Open a folder or repo" })).toBeVisible();
    await expect(menu.getByRole("menuitem", { name: /Menorah insert/ })).toBeVisible();
    await expect(menu.getByRole("menuitem", { name: "New Part…" })).toBeVisible();
    await page.screenshot({ path: `${OUT}strip-open-part-menu-dark.png`, animations: "disabled" });

    // nothing run yet: the sheet opens and says what to do instead of an error
    await menu.getByRole("menuitem", { name: "Make one from today's session" }).click();
    await expect.poll(() => tap.sent.find((m) => m.type === "draftFromSession")).toMatchObject({ type: "draftFromSession" });
    await expect(sheet(page)).toBeVisible();
    await expect(sheet(page).getByRole("heading", { name: "Nothing to save yet: run a file first" })).toBeVisible();
    await expect(page.locator(".pane-copilot")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(sheet(page)).toBeHidden();
    await page.waitForTimeout(200);
    expect(tap.sent.some((m) => m.type === "realtime" && m["action"] === "hold")).toBe(false);
  });

  test("(a) a repo opened by URL: its suggestion drafts the steps (M3), answer, save, and the Part has them", async ({ page }) => {
    test.setTimeout(120_000);
    const tap = await tapSocket(page);
    await open(page, { theme: "dark" });
    await strip(page).getByRole("button", { name: /Open a Part/ }).click();
    await page.getByRole("menu", { name: "Parts" }).getByRole("menuitem", { name: "Open a folder or repo" }).click();
    await page.getByRole("textbox", { name: "Repository URL or path" }).fill(`file://${join(repoDir, "repo-bracket")}`);
    await page.getByRole("button", { name: "Open", exact: true }).click();
    // the import opens the Part, and offers to draft its steps
    await expect(strip(page)).toContainText("repo-bracket", { timeout: 30000 });
    await actOnSuggestion(page, "Draft steps");
    await expect.poll(() => tap.sent.find((m) => m.type === "draftFromPart")).toMatchObject({ partId: "repo-bracket" });

    const s = sheet(page);
    await expect(s.getByRole("heading", { name: "New Part from a repo" })).toBeVisible({ timeout: 20000 });
    await expect(s).toContainText(/…\/z1-e2e-repo-\w+\/repo-bracket · main · 6 files/);
    await expect(s).toContainText("Draft · nothing saved yet");
    // what the scan found: the files, the probe file tinted, the README lines it used
    const found = s.getByRole("region", { name: "What I found" });
    await expect(found.getByRole("list", { name: "G-code files" }).getByRole("listitem")).toHaveCount(4);
    await expect(found.locator(".ds-file.k-probe-gcode")).toContainText("probe-corner.nc");
    await expect(found.getByRole("list", { name: "Models" })).toContainText("bracket.step");
    await expect(found).toContainText('README.md · "Making one"');
    await expect(found.locator(".ds-readme li.used")).toHaveCount(7);
    // the steps, with the question it couldn't answer alone
    const steps = s.getByRole("region", { name: "Steps" });
    await expect(steps).toContainText("10 steps · 2 setups · 1 question");
    await expect(steps).toContainText("Clamp the blank in the vise");
    await expect(s).toContainText("Saving writes process.yaml and PART.md to the controller branch.");
    // the copilot's note on the draft, beside the sheet
    const cp = page.locator(".pane-copilot");
    await expect(cp.getByRole("note", { name: "About this draft" })).toContainText('I drafted 10 steps in 2 setups from README.md\'s "Making one" section and the 4 G-code files.');
    await expect.poll(() => tap.sent.filter((m) => m.type === "draftShown").at(-1)?.["draftId"]).toMatch(/^draft-/);
    await page.screenshot({ path: `${OUT}draft-sheet-repo-dark.png` });
    await lightShot(page, `${OUT}draft-sheet-repo-light.png`);

    await steps.getByRole("radio", { name: /Yes, restore per setup/ }).click();
    await expect(steps.locator(".pv-draft-h")).toHaveText(/10 steps · 2 setups$/);
    await s.getByRole("button", { name: "Save Part" }).click();
    // saved: the sheet closes, the Part opens on its Steps, and a toast says so
    await expect(s).toBeHidden({ timeout: 20000 });
    await expect(page.getByText(/Saved Part repo-bracket · 1\d steps/)).toBeVisible();
    const pv = page.getByRole("region", { name: "Part view" });
    await expect(pv.getByRole("tab", { name: /^Steps/ })).toHaveAttribute("aria-selected", "true");
    await expect(pv).toContainText("Clamp the blank in the vise");
    const yaml = await (await fetch(`${base()}/api/parts/repo-bracket/file?path=process.yaml`)).text();
    expect(yaml).toContain("Clamp the blank in the vise");
    // back to plain files for the next test
    await strip(page).getByRole("button", { name: /repo-bracket/ }).click();
    await page.getByRole("menu", { name: "Parts" }).getByRole("menuitem", { name: "Close this Part" }).click();
    await expect(strip(page)).toBeVisible();
  });

  test("(b) a file run twice: Make a Part from today (M4), change the span, answer, name it, save the new Part", async ({ page }) => {
    test.setTimeout(150_000);
    // a small file in the library, run twice with a hand-typed Z offset in between
    const up = await fetch(`${base()}/api/files`, { method: "POST", headers: { "content-type": "application/octet-stream", "x-filename": "e2e-pocket.nc" }, body: POCKET });
    expect(up.ok).toBeTruthy();
    const files = (await (await fetch(`${base()}/api/files`)).json()) as { id: string; name: string }[];
    const file = files.find((f) => f.name === "e2e-pocket.nc");
    if (!file) throw new Error("upload missing");
    const m = await machine();
    try {
      // G54 mid-bed (inside travel), set before the session starts with homing
      m.send({ type: "command", line: "G10 L2 P1 X-150 Y-130 Z-60" });
      await new Promise((r) => setTimeout(r, 500));
      const homed = m.wait((x) => x.type === "homed" && x["homed"] === true, 40000, "homing");
      m.send({ type: "home" });
      await homed;
      await m.wait((x) => x.type === "status" && (x["status"] as { state?: string })?.state === "Idle", 20000, "idle after homing");
      const play = async () => {
        const done = m.wait((x) => x.type === "job" && (x["job"] as { libraryId?: string; phase?: string }).libraryId === file.id && ["done", "failed"].includes(String((x["job"] as { phase?: string }).phase)), 40000, "the job to finish");
        m.send({ type: "runLibraryFile", id: file.id });
        const j = (await done)["job"] as { phase: string; message?: string };
        expect(j.phase, j.message).toBe("done");
        await new Promise((r) => setTimeout(r, 800));
      };
      await play();
      m.send({ type: "command", line: "G10 L20 P1 Z-0.15" });
      await new Promise((r) => setTimeout(r, 800));
      await play();
    } finally {
      m.close();
    }

    const tap = await tapSocket(page);
    await open(page, { theme: "dark" });
    await actOnSuggestion(page, "Make a Part from today");
    await expect.poll(() => tap.sent.find((x) => x.type === "draftFromSession")).toBeTruthy();
    const s = sheet(page);
    await expect(s.getByRole("heading", { name: "Save today as steps" })).toBeVisible({ timeout: 20000 });
    const tl = s.getByRole("list", { name: "Your session" });
    const rows = tl.getByRole("checkbox");
    await expect(rows.filter({ hasText: "Played e2e-pocket.nc" })).toHaveCount(2);
    // the drafter's span stops before the second play (piece 2)
    const second = rows.filter({ hasText: "Played e2e-pocket.nc" }).last();
    await expect(second).toHaveAttribute("aria-checked", "false");
    await expect(second).toContainText("piece 2?");
    const steps = s.getByRole("region", { name: "Steps" });
    await expect(steps.locator(".pv-drow")).not.toHaveCount(0);
    const before = await steps.locator(".pv-drow").count();
    await expect(page.locator(".pane-copilot").getByRole("note", { name: "About this draft" })).toContainText(/I selected \d\d:\d\d to \d\d:\d\d, everything up to where e2e-pocket\.nc starts again/);

    // tick the second play: the span's end moves there and the steps are redrafted
    await second.click();
    await expect(second).toHaveAttribute("aria-checked", "true");
    await expect(s.getByRole("status").filter({ hasText: "Redrafting…" })).toBeVisible();
    await expect(s.getByRole("status").filter({ hasText: "Redrafting…" })).toBeHidden({ timeout: 15000 });
    await expect.poll(() => tap.sent.filter((x) => x.type === "draftUpdate").length).toBeGreaterThan(0);
    await expect(steps.locator(".pv-drow")).toHaveCount(before + 1);
    await expect(steps).toContainText(/again/);

    // where did the hand-typed number come from? (asked when the typed offset is in the span)
    const unanswered = steps.locator("section.pv-q:not(.answered)").getByRole("radio", { name: /Only this once/ });
    for (let i = 0; i < 4 && (await unanswered.count()) > 0; i++) {
      await unanswered.first().click();
      await page.waitForTimeout(300);
    }
    const name = s.getByRole("textbox", { name: "Part name" });
    await name.fill("Pocket plate");
    await name.press("Enter");
    await expect.poll(() => tap.sent.filter((x) => x.type === "draftUpdate").some((x) => (x["draft"] as { name?: string }).name === "Pocket plate")).toBe(true);
    await expect(s).toContainText("Saving makes a new Part with copies of this file, its steps in process.yaml.");
    await page.screenshot({ path: `${OUT}draft-sheet-session-dark.png` });
    await lightShot(page, `${OUT}draft-sheet-session-light.png`);

    // Escape with edits asks first; a second Escape keeps editing
    await s.getByRole("heading", { name: "Save today as steps" }).click();
    await page.keyboard.press("Escape");
    await expect(s.getByRole("alertdialog")).toContainText("Close and discard this draft?");
    await page.keyboard.press("Escape");
    await expect(s.getByRole("alertdialog")).toBeHidden();
    await expect(s).toBeVisible();
    expect(tap.sent.some((x) => x.type === "realtime" && x["action"] === "hold")).toBe(false);

    await s.getByRole("button", { name: "Save Part" }).click();
    await expect.poll(() => tap.recv.filter((x) => x.type === "draftSaved" || x.type === "draftError").map((x) => JSON.stringify(x)).join("\n"), { timeout: 20000 }).toContain("draftSaved");
    await expect(s).toBeHidden({ timeout: 20000 });
    await expect(page.getByText(/Saved Part Pocket plate · \d+ steps/)).toBeVisible();
    await expect(strip(page)).toContainText("Pocket plate");
    const pv = page.getByRole("region", { name: "Part view" });
    await expect(pv.getByRole("tab", { name: /^Steps/ })).toHaveAttribute("aria-selected", "true");
    await expect(pv).toContainText(/again/);
  });

  test("phone: the sheet is full screen, with Session / Steps to switch", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const tap = await tapSocket(page);
    await open(page, { theme: "dark" });
    tap.inject({
      type: "suggestions",
      suggestions: [
        {
          id: "sg-phone",
          trigger: "file_repeat",
          title: "Running this file again?",
          body: "You ran `e2e-pocket.nc` twice.",
          actions: [{ id: "make", label: "Make a Part from today", kind: "draft_session", primary: true }],
          context: {},
          createdAt: Date.now(),
        },
      ],
    });
    await page.getByRole("button", { name: "Suggestions (1)" }).click();
    await page.getByRole("dialog", { name: "Suggestion" }).getByRole("button", { name: "Make a Part from today" }).click();
    const s = sheet(page);
    await expect(s.getByRole("heading", { name: "Save today as steps" })).toBeVisible({ timeout: 20000 });
    const box = await s.boundingBox();
    expect(box && box.width >= 389).toBeTruthy();
    const tabs = s.getByRole("tablist", { name: "Sheet sections" });
    await expect(tabs).toBeVisible();
    await expect(s.getByRole("region", { name: "Steps" })).toBeVisible();
    await expect(s.getByRole("region", { name: "Your session" })).toBeHidden();
    // the made-up suggestion isn't on the server, so its button press got "That suggestion is gone."
    const toast = page.getByRole("button", { name: "Dismiss" });
    if (await toast.first().isVisible().catch(() => false)) await toast.first().click();
    await page.screenshot({ path: `${OUT}phone-draft-sheet-dark.png` });
    await tabs.getByRole("tab", { name: "Session" }).click();
    await expect(s.getByRole("region", { name: "Your session" })).toBeVisible();
    await expect(s.getByRole("region", { name: "Steps" })).toBeHidden();
    const over = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(over).toBeLessThanOrEqual(0);
    await s.getByRole("button", { name: "Discard" }).click();
    await expect(s).toBeHidden();
  });
});
