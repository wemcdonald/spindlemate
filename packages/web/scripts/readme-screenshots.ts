/**
 * Takes the README's web screenshots into docs/images: the real server and web app on the simulated
 * Z1, with a scripted model behind the copilot. The model's words are written below; the tool calls,
 * the safety checks and the plan are the real thing. Needs the e2e build first:
 *
 *   cd packages/web && pnpm vite build --outDir dist-e2e --emptyOutDir && pnpm exec tsx scripts/readme-screenshots.ts
 */
import { chromium, type BrowserContextOptions, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { startStack } from "../e2e/stack.ts";

const OUT = fileURLToPath(new URL("../../../docs/images/", import.meta.url));
mkdirSync(OUT, { recursive: true });

// --- the job: a round coaster with an engraved rosette, cut out in three passes with one tool ---
const xy = (r: number, a: number) => `X${(45 + r * Math.cos(a)).toFixed(3)} Y${(45 + r * Math.sin(a)).toFixed(3)}`;
function coaster(): string {
  const g = ["(coaster: rosette, then the outline)", "G21 G90 G54", "M6 T1", "M3 S12000", "G53 G0 Z-1"];
  const loop = (r: (a: number) => number, depths: number[], n: number) => {
    g.push(`G0 ${xy(r(0), 0)}`, "G0 Z3");
    for (const z of depths) {
      g.push(`G1 Z${z} F200`);
      for (let i = 1; i <= n; i++) g.push(`G1 ${xy(r((i / n) * 2 * Math.PI), (i / n) * 2 * Math.PI)} F900`);
    }
    g.push("G0 Z3");
  };
  for (let k = 0; k < 6; k++) loop((a) => 23 + 14 * Math.sin(6 * a + (k * Math.PI) / 3), [-0.6], 360);
  loop(() => 40, [-0.8], 180);
  loop(() => 46.6, [-3.4, -6.8, -10.1], 180);
  g.push("M5", "G53 G0 Z-1", "M30");
  return g.join("\n");
}

// --- the scripted model: one entry per turn ---
interface Turn {
  text?: string;
  calls?: { name: string; args: object }[];
}
const TURNS: Turn[] = [
  { calls: [{ name: "get_status", args: {} }, { name: "get_offsets", args: {} }, { name: "get_file_stats", args: { name: "coaster.nc" } }, { name: "run_prepare", args: { file: "coaster.nc" } }] },
  {
    text: "The 3D probe is in and the machine is homed, so I can start with the walnut. `coaster.nc` takes about 5 minutes with one tool. Its outline goes **0.1 mm past** a 10 mm blank, so check there's a spoilboard under it.",
    calls: [
      {
        name: "propose_plan",
        args: {
          title: "Find the walnut's top, then cut the coaster",
          summary: "Probe the top of the blank, set work Z0 there, then run coaster.nc with the 1/8\" end mill.",
          steps: [
            { description: "Raise Z to the top of travel", gcode: ["G53 G0 Z-1"] },
            { description: "Move over the middle of the blank, still at full height", gcode: ["G53 G0 X-105 Y-85"] },
            { description: "Lower Z 39 mm, to machine Z -40, above the blank", gcode: ["G53 G0 Z-40"], confirmPrompt: "Is there nothing under the probe but the blank?" },
            { description: "Probe down up to 20 mm, until it touches the walnut", gcode: ["G38.2 Z-20 F80"], capture: { kind: "probe", name: "blank_top", axis: "z" } },
            { description: "Set work origin 1 (G54) Z0 here. Nothing moves", gcode: ["G10 L20 P1 Z0"] },
            { description: "Raise Z to the top of travel", gcode: ["G53 G0 Z-1"] },
            { description: "Cut the coaster. The file asks for the 1/8\" end mill first", gcode: ["play /sd/gcodes/coaster.nc"] },
          ],
        },
      },
    ],
  },
];

const model = createServer((req, res) => {
  req.resume().on("end", () => {
    const t = TURNS.shift() ?? { text: "Done." };
    const send = (delta: object, finish: string | null) => res.write(`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (t.text) send({ content: t.text }, null);
    if (t.calls) send({ tool_calls: t.calls.map((c, index) => ({ index, id: `c${TURNS.length}-${index}`, type: "function", function: { name: c.name, arguments: JSON.stringify(c.args) } })) }, null);
    send({}, t.calls ? "tool_calls" : "stop");
    res.end("data: [DONE]\n\n");
  });
});
await new Promise<void>((r) => model.listen(0, "127.0.0.1", r));

const stack = await startStack();
const browser = await chromium.launch({ args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"] });
try {
  const post = async (path: string, method: string, body: string, headers: Record<string, string>) => {
    const r = await fetch(stack.baseUrl + path, { method, body, headers });
    if (!r.ok) throw new Error(`${path}: ${r.status} ${await r.text()}`);
    return r;
  };
  const json = { "content-type": "application/json" };
  await post("/api/settings/ai", "PUT", JSON.stringify({ provider: "custom", model: "scripted", apiKey: "none", baseUrl: `http://127.0.0.1:${(model.address() as AddressInfo).port}/v1` }), json);
  await post("/api/files", "POST", coaster(), { "content-type": "application/octet-stream", "x-filename": "coaster.nc" });
  // with a password set, the app doesn't show its "no password" banner
  const cookie = (await post("/api/password", "POST", JSON.stringify({ password: "readme-screenshots" }), json)).headers.get("set-cookie")?.split(";")[0] ?? "";
  const [name, value] = cookie.split("=") as [string, string];

  const ws = new WebSocket(`${stack.baseUrl.replace("http", "ws")}/ws`, { headers: { cookie } } as unknown as string[]);
  await new Promise((r) => (ws.onopen = r));
  let planned: () => void = () => {};
  let no: (e: Error) => void = () => {};
  const done = new Promise<void>((r, x) => ((planned = r), (no = x)));
  let gotRun: (id: string) => void = () => {};
  ws.onmessage = (e) => {
    const m = JSON.parse(String(e.data)) as { type: string; event?: { kind: string; status?: string }; run?: { id: string; name: string } };
    if (m.type === "run" && m.run?.name === "Nine inserts") gotRun(m.run.id);
    if (m.type === "copilot" && process.env["DEBUG"]) console.log(JSON.stringify(m).slice(0, 1500));
    if (m.type === "copilot" && m.event?.status === "rejected") no(new Error("the safety check refused the plan; run with DEBUG=1"));
    if (m.type === "copilot" && m.event?.kind === "done") planned();
  };
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const send = (m: object) => ws.send(JSON.stringify(m));
  await sleep(3000);
  for (const line of ["$H", "M493.2 T9999", "G10 L2 P1 X-150 Y-130 Z-60", "$#"]) send({ type: "command", line });
  await sleep(4000); // homing
  const shot = async (file: string, size: BrowserContextOptions, ui: object, act: (p: Page) => Promise<void>) => {
    const ctx = await browser.newContext({ deviceScaleFactor: 2, ...size });
    await ctx.addCookies([{ name, value, url: stack.baseUrl }]);
    await ctx.addInitScript((v) => localStorage.setItem("z1.ui.v1", JSON.stringify(v)), ui);
    const page = await ctx.newPage();
    await page.goto(stack.baseUrl);
    await page.getByText(/homed/).first().waitFor({ timeout: 20000 });
    await act(page);
    await page.waitForTimeout(3000);
    await page.screenshot({ path: `${OUT}${file}`, animations: "disabled" });
    await ctx.close();
  };
  const showOnBed = async (p: Page, file: string) => {
    await p.keyboard.press("ControlOrMeta+k");
    await p.locator(".palette input").fill(`show on bed ${file}`);
    await p.keyboard.press("Enter");
  };

  // --- a Part run: the demo Part, on its second setup (rotary chuck) ---
  const parts = (await (await fetch(`${stack.baseUrl}/api/parts`, { headers: { cookie } })).json()) as { id: string; slug: string }[];
  const demo = parts.find((x) => x.slug === "menorah-insert");
  if (!demo) throw new Error("no demo Part");
  for (const line of ["G10 L2 P2 X-60 Y-100 Z-56.265", "G55", "G0 A30", "$#", "$G"]) send({ type: "command", line });
  const started = new Promise<string>((r) => (gotRun = r));
  send({ type: "partOpen", partId: demo.id });
  send({ type: "runCreate", processId: `${demo.id}:main`, quantity: 9, order: "piece_major", name: "Nine inserts" });
  const runId = await started;
  send({ type: "runStart", runId });
  await sleep(300);
  send({ type: "opOverride", runId, piece: 1, opId: "op10", reason: "screenshot" });
  await sleep(600);
  await shot("part-run.png", { viewport: { width: 1440, height: 900 } }, { theme: "dark", bedView: "3d", layout: { wi: 340, wr: 480, rc: 0.3, peekInstrument: true, peekCopilot: true, peekOther: false, tab: "part" } }, async (p) => {
    await p.getByText("Menorah insert").first().waitFor();
  });
  send({ type: "runAbort", runId });
  send({ type: "partOpen", partId: undefined });
  for (const line of ["G54", "G0 A0", "$#", "$G"]) send({ type: "command", line });
  await sleep(1500);

  // --- the copilot: a plan waiting for approval ---
  send({ type: "copilotSend", conversationId: undefined, text: "The walnut blank is clamped, 10 mm thick. Find its top, then cut the coaster." });
  await Promise.race([done, new Promise((_, late) => setTimeout(() => late(new Error("the copilot didn't finish")), 30000))]);

  const openChat = async (p: Page) => {
    await p.locator(".copilot select, .pane-copilot select").first().selectOption({ index: 1 });
    await p.getByText("The walnut blank is clamped").last().waitFor();
  };
  const layout = { wi: 340, wr: 500, rc: 0.86, peekInstrument: false, peekCopilot: false, peekOther: true, tab: "files" };
  await shot("copilot-plan.png", { viewport: { width: 1440, height: 1040 } }, { theme: "dark", bedView: "3d", layout }, async (p) => {
    await openChat(p);
    await showOnBed(p, "coaster");
    await p.locator(".bed3d canvas").hover();
    await p.waitForTimeout(1500);
    for (let i = 0; i < 6; i++) await p.mouse.wheel(0, -120);
  });
  await shot("phone-plan.png", { viewport: { width: 402, height: 874 }, isMobile: true, hasTouch: true }, { theme: "dark" }, async (p) => {
    await p.getByRole("navigation", { name: "Sections" }).getByRole("button", { name: "Copilot", exact: true }).click();
    await openChat(p);
  });
  ws.close();
} finally {
  await browser.close();
  await stack.stop();
  model.close();
}
