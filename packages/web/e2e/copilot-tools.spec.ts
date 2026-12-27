import { expect, test } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** A run of copilot tool calls is one row: the current call while it works, a fold to open afterwards. */

const OUT = fileURLToPath(new URL("../test-results/", import.meta.url));
mkdirSync(OUT, { recursive: true });

for (const theme of ["dark", "light"] as const) {
  test(`tool calls fold into one row (${theme})`, async ({ page }) => {
    let inject: (m: object) => void = () => {};
    await page.routeWebSocket(/\/ws$/, (ws) => {
      const server = ws.connectToServer();
      inject = (m) => ws.send(JSON.stringify(m));
      ws.onMessage((m) => server.send(m));
      server.onMessage((m) => ws.send(m));
    });
    await page.addInitScript((t) => localStorage.setItem("z1.ui.v1", JSON.stringify({ theme: t })), theme);
    await page.goto(process.env["E2E_BASE_URL"] ?? "");
    await expect(page.locator(".live-pill", { hasText: /Live/ })).toBeVisible({ timeout: 20000 });

    const conversationId = "c-tools";
    const ev = (event: object) => inject({ type: "copilot", event: { conversationId, ...event } });
    let n = 0;
    const say = (role: string, text: string, toolName?: string) => ev({ kind: "message", message: { id: `m${++n}`, ts: n, role, text, toolName } });
    const start = (name: string) => ev({ kind: "toolCall", id: name, name, input: {} });
    const finish = (name: string, text: string) => {
      ev({ kind: "toolResult", id: name, name, isError: false, summary: "" });
      say("tool", text, name);
    };

    inject({ type: "conversation", conversation: { id: conversationId, title: "Fix the pocket", provider: "anthropic", createdAt: 0, updatedAt: 0 }, messages: [] });
    say("user", "Why does the pocket script fail?");
    ev({ kind: "started" });
    const log = page.locator(".copilot .log");
    const rows = log.locator(".toolgroup");
    await expect(rows).toHaveText("Thinking…");

    // working: one row, on the current call
    start("part_list");
    await expect(rows).toHaveText("part_list…");
    finish("part_list", "part_list: pocket.py, stock.toml, README.md");
    start("part_read");
    finish("part_read", "part_read: import cadquery as cq");
    await expect(rows).toHaveCount(1);
    await expect(rows).toContainText("part_read: import cadquery as cq");
    start("part_run");
    await expect(rows).toContainText("part_run…");
    await expect(rows).toContainText("2 done");
    await expect(log).not.toContainText("part_list");
    await page.locator(".copilot").screenshot({ path: `${OUT}copilot-tools-live-${theme}.png`, animations: "disabled" });

    // opened while it works, it stays open when the reply starts
    await rows.getByRole("button").click();
    await expect(rows.locator(".tg-list .toolline")).toHaveCount(2);
    finish("part_run", "part_run failed: exit 1");
    ev({ kind: "delta", text: "The script " });
    await expect(rows.locator(".tg-list .toolline")).toHaveCount(3);
    await page.locator(".copilot").screenshot({ path: `${OUT}copilot-tools-open-${theme}.png`, animations: "disabled" });

    // done and folded: what ran, and that one failed
    await rows.getByRole("button").first().click();
    say("assistant", "The script imports `cadquery`, which isn't in the Part's environment. I can add it.");
    ev({ kind: "done", stop: "end_turn" });
    await expect(rows).toHaveCount(1);
    await expect(rows.locator(".tg-list")).toHaveCount(0);
    await expect(rows).toContainText("3 tool calls");
    await expect(rows).toContainText("1 failed");
    await page.locator(".copilot").screenshot({ path: `${OUT}copilot-tools-done-${theme}.png`, animations: "disabled" });
  });
}
