import { expect, test } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { startStack, type Stack } from "./stack.ts";

/**
 * A copilot plan that changes to the 3D probe itself, then probes, with a cutter in the spindle: Run
 * is available, and the plan gets to the probe move. Its own stack, with a scripted model behind the copilot.
 */

const OUT = fileURLToPath(new URL("../test-results/", import.meta.url));
mkdirSync(OUT, { recursive: true });

const PLAN = {
  title: "Change to the probe, then find the top",
  summary: "Put the 3D probe in, then touch the top of the stock.",
  steps: [
    { description: "Raise Z to the top of travel", gcode: ["G53 G0 Z-1"] },
    { description: "Change to the 3D probe", gcode: ["M6 T9999"] },
    { description: "Raise Z to the top of travel", gcode: ["G53 G0 Z-1"] },
    { description: "Move over the stock at full height", gcode: ["G53 G0 X-105 Y-85"] },
    { description: "Probe down up to 20 mm, until it touches", gcode: ["G38.2 Z-20 F600"], capture: { kind: "probe", name: "top", axis: "z" } },
  ],
};

let stack: Stack;
let model: Server;
test.beforeAll(async () => {
  let calls = 0;
  model = createServer((req, res) => {
    req.resume().on("end", () => {
      const first = calls++ === 0;
      const send = (delta: object, finish: string | null) => res.write(`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (first) send({ tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "propose_plan", arguments: JSON.stringify(PLAN) } }] }, null);
      else send({ content: "Ready." }, null);
      send({}, first ? "tool_calls" : "stop");
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((r) => model.listen(0, "127.0.0.1", r));
  stack = await startStack();
});
test.afterAll(async () => {
  await stack?.stop();
  model?.close();
});

test("after a failed probe check, Run follows the setting that allows it", async ({ page }) => {
  let inject: (m: object) => void = () => {};
  await page.routeWebSocket(/\/ws$/, (ws) => {
    const server = ws.connectToServer();
    inject = (m) => ws.send(JSON.stringify(m));
    ws.onMessage((m) => server.send(m));
    // the simulated probe always passes its check: the test says which tool is in and that it failed
    server.onMessage((m) => {
      if (!String(m).startsWith('{"type":"toolState"')) ws.send(m);
    });
  });
  await page.goto(stack.baseUrl);
  await expect(page.locator(".live-pill")).toContainText(/Live/, { timeout: 20000 });
  const { safety } = (await (await page.request.get(`${stack.baseUrl}/api/settings`)).json()) as { safety: object };
  const setCheck = async (requireProbeCheck: boolean) => expect((await page.request.put(`${stack.baseUrl}/api/settings/safety`, { data: { ...safety, requireProbeCheck } })).ok()).toBe(true);

  const step = { index: 0, description: "Probe down", gcode: ["G38.2 Z-5 F80"], status: "pending", output: [], verdict: { verdict: "confirm", categories: ["probe"], reasons: [] } };
  inject({ type: "toolState", tool: { tool: 9999, tlo: 0 }, probe: { registered: true, which: "3d", alive: false } });
  inject({ type: "plan", plan: { id: "p-failed-check", title: "Touch the top", summary: "", source: "copilot", mode: "auto", status: "proposed", steps: [step], results: {}, createdAt: Date.now(), updatedAt: Date.now() } });
  const card = page.locator(".plan", { hasText: "Touch the top" }).first();
  const runBtn = card.getByRole("button", { name: "Run", exact: true });
  await expect(card).toContainText("Blocked now: probe signal check failed");
  await expect(runBtn).toBeDisabled();
  await setCheck(false);
  await expect(runBtn).toBeEnabled();
  await expect(card.locator(".reqs")).toContainText("failed its signal check (allowed in Settings)");
  await card.screenshot({ path: `${OUT}probe-check-allowed.png`, animations: "disabled" });
  await setCheck(true);
  await expect(runBtn).toBeDisabled();
});

test("a plan that loads the probe itself can run from a cutter", async ({ page }) => {
  test.setTimeout(90_000);
  const port = (model.address() as AddressInfo).port;
  const r = await page.request.put(`${stack.baseUrl}/api/settings/ai`, { data: { provider: "custom", model: "scripted", apiKey: "none", baseUrl: `http://127.0.0.1:${port}/v1` } });
  expect(r.ok()).toBe(true);
  await page.goto(stack.baseUrl);
  await expect(page.locator(".live-pill")).toContainText(/Live/, { timeout: 20000 });

  const ws = new WebSocket(`${stack.baseUrl.replace("http", "ws")}/ws`);
  await new Promise((ok) => (ws.onopen = ok));
  const send = (m: object) => ws.send(JSON.stringify(m));
  send({ type: "home" });
  await expect(page.getByText(/homed/).first()).toBeVisible({ timeout: 20000 });
  await page.waitForTimeout(1500);
  send({ type: "copilotSend", conversationId: undefined, text: "Find the top of the stock." });

  const card = page.locator(".plan", { hasText: PLAN.title }).first();
  const runBtn = card.getByRole("button", { name: "Run", exact: true });
  await expect(card.locator(".reqs")).toContainText("✓ probe goes in at step 2", { timeout: 20000 });
  await expect(card).not.toContainText("Blocked now");
  await expect(runBtn).toBeEnabled();
  await card.screenshot({ path: `${OUT}probe-plan.png`, animations: "disabled" });

  await runBtn.click();
  // Answer each question, and Continue once the probe is "in". The simulated bed has nothing to
  // touch, so getting as far as a missed probe is the whole plan working.
  const cont = page.getByRole("button", { name: "Continue", exact: true }).first();
  const missed = card.getByText(/^Paused \(probe failed\)/);
  await expect(async () => {
    if (await missed.isVisible()) return;
    if (await cont.isVisible()) await cont.click({ timeout: 500 });
    await expect(missed).toBeVisible({ timeout: 300 });
  }).toPass({ timeout: 40_000 });
  await expect(card.locator(".step").nth(1)).toHaveClass(/st-done/);
  await expect(card.locator(".reqs")).toContainText("✓ probe registered");
  await card.screenshot({ path: `${OUT}probe-plan-ran.png`, animations: "disabled" });
  ws.close();
});
