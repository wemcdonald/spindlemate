import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import type { ClientMessage, ServerMessage } from "@spindlemate/protocol";
import { AnthropicProvider } from "../src/copilot/anthropic.js";
import type { CliDeps } from "../src/copilot/cli/base.js";
import { ClaudeCodeProvider } from "../src/copilot/cli/claudeCode.js";
import { CodexProvider } from "../src/copilot/cli/codex.js";
import { CopilotMcpBridge } from "../src/copilot/cli/mcpBridge.js";
import { Copilot } from "../src/copilot/copilot.js";
import { sniffImage, type ImageInput } from "../src/copilot/images.js";
import { OpenAICompatibleProvider } from "../src/copilot/openai.js";
import { OpenAIResponsesProvider } from "../src/copilot/openaiResponses.js";
import { ProviderError } from "../src/copilot/provider.js";
import { registerCopilot } from "../src/copilot/register.js";
import { rig, say, StubProvider, until, type StubMsg, type StubUser } from "./support/scripted.js";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
const B64 = JPEG.toString("base64");
const photo: ImageInput = { mediaType: "image/jpeg", data: B64 };

function setup(script: ConstructorParameters<typeof StubProvider>[0]) {
  const r = rig();
  cleanups.push(r.cleanup);
  const provider = new StubProvider(script);
  const deps = { store: r.store, plans: r.plans, tools: r.toolDeps, provider: () => provider, approvalMode: r.approvalMode, systemPrompt: "S" };
  return { ...r, provider, deps, copilot: new Copilot(deps) };
}
const users = (h: StubMsg[]) => h.filter((m): m is StubUser => m.role === "user");

describe("photos in copilot messages", () => {
  it("knows an image by its content", () => {
    expect(sniffImage(JPEG)).toBe("image/jpeg");
    expect(sniffImage(Buffer.from("\x89PNG\r\n\x1a\n", "latin1"))).toBe("image/png");
    expect(sniffImage(Buffer.from("RIFF1234WEBPVP8 "))).toBe("image/webp");
    expect(sniffImage(Buffer.from("<svg onload=alert(1)>"))).toBeUndefined();
    expect(sniffImage(Buffer.alloc(0))).toBeUndefined();
  });

  it("reach the model with the message, stay in later turns and survive a restart", async () => {
    const s = setup([say("A chipped end mill."), say("Yes.")]);
    const img = s.copilot.conversations.addImage(JPEG)!;
    const id = await s.copilot.send(undefined, "", [img]);
    expect(users(s.provider.requests[0]!.history)[0]).toMatchObject({ text: "", images: [photo] });
    expect(s.copilot.summary(id)?.conversation.title).toBe("Photo");
    expect(s.copilot.summary(id)?.messages[0]).toMatchObject({ role: "user", text: "", images: [img] });

    const restarted = new Copilot(s.deps);
    await restarted.send(id, "Replace it?");
    expect(users(s.provider.requests[1]!.history)[0]).toMatchObject({ images: [photo] });
    expect(restarted.summary(id)?.messages[0]?.images).toEqual([img]);
    expect(restarted.conversations.image(img)?.bytes.equals(JPEG)).toBe(true);
  });

  it("a photo the provider refuses leaves the history, so the conversation goes on", async () => {
    const refuse = () => {
      throw new ProviderError("This model does not support images", false, true);
    };
    const s = setup([refuse, say("Hello.")]);
    const id = await s.copilot.send(undefined, "What is this?", [s.copilot.conversations.addImage(JPEG)!]);
    expect(s.copilot.summary(id)?.messages.at(-1)).toMatchObject({ role: "error", text: expect.stringContaining("left out of the conversation") });
    // also in what was stored
    await new Copilot(s.deps).send(id, "Never mind");
    const first = users(s.provider.requests[1]!.history)[0]!;
    expect(first.images).toBeUndefined();
    expect(first.text).toContain("What is this?");
    expect(first.text).toContain("you can't see it");
    expect(first.context).toContain("<machine_context>");
  });

  it("an outage keeps the photo for the next try", async () => {
    const down = () => {
      throw new ProviderError("rate limit", true);
    };
    const s = setup([down, say("ok")]);
    const id = await s.copilot.send(undefined, "Look", [s.copilot.conversations.addImage(JPEG)!]);
    await s.copilot.send(id, "try again");
    expect(users(s.provider.requests[1]!.history)[0]?.images).toEqual([photo]);
  });

  it("each API gets its own shape", () => {
    expect(new AnthropicProvider({ apiKey: "x" }).userMessage("What?", "CTX", [photo])).toEqual([
      {
        role: "user",
        content: [
          { type: "text", text: "CTX" },
          { type: "image", source: { type: "base64", media_type: "image/jpeg", data: B64 } },
          { type: "text", text: "What?" },
        ],
      },
    ]);
    expect(new OpenAIResponsesProvider({ model: "gpt-x", apiKey: "x" }).userMessage("What?", "CTX", [photo])).toMatchObject([
      { content: [{ type: "input_image", image_url: `data:image/jpeg;base64,${B64}` }, { type: "input_text", text: "CTX\n\nWhat?" }] },
    ]);
    expect(new OpenAICompatibleProvider({ model: "m" }).userMessage("", undefined, [photo])).toEqual([{ role: "user", content: [{ type: "image_url", image_url: { url: `data:image/jpeg;base64,${B64}` } }] }]);
  });
});

describe("photo upload", () => {
  it("stores an image, serves it back, refuses the rest, and sends it by id", async () => {
    const s = setup([say("Seen.")]);
    const app = Fastify();
    cleanups.push(() => app.close());
    app.addContentTypeParser("application/octet-stream", { parseAs: "buffer" }, (_req, body, done) => done(null, body));
    const ext = registerCopilot(app, { broadcast: () => undefined, copilot: s.copilot, plans: s.plans });
    const post = (payload: Buffer) => app.inject({ method: "POST", url: "/api/copilot/images", headers: { "content-type": "application/octet-stream" }, payload });

    const up = await post(JPEG);
    expect(up.statusCode).toBe(200);
    const { id } = up.json<{ id: string }>();
    const got = await app.inject(`/api/copilot/images/${id}`);
    expect(got.headers["content-type"]).toBe("image/jpeg");
    expect(got.rawPayload.equals(JPEG)).toBe(true);
    expect((await app.inject("/api/copilot/images/nope")).statusCode).toBe(404);
    expect((await post(Buffer.from("<html>"))).statusCode).toBe(415);
    expect((await post(Buffer.concat([JPEG, Buffer.alloc(3_500_000)]))).statusCode).toBe(413);

    const replies: ServerMessage[] = [];
    const send = (m: ClientMessage) => ext.handle(m, (r) => replies.push(r));
    await expect(send({ type: "copilotSend", conversationId: undefined, text: " " })).rejects.toThrow("Empty message");
    await expect(send({ type: "copilotSend", conversationId: undefined, text: "x", images: Array<string>(11).fill(id) })).rejects.toThrow("At most 10");
    await send({ type: "copilotSend", conversationId: undefined, text: "x", images: ["gone"] });
    await until(() => replies.length === 1);
    expect(replies[0]).toMatchObject({ type: "error", message: "No photo gone" });
    await send({ type: "copilotSend", conversationId: undefined, text: "", images: [id] });
    await until(() => s.provider.requests.length === 1);
    expect(users(s.provider.requests[0]!.history)[0]?.images).toEqual([photo]);
    await until(() => s.copilot.busyCount === 0);
  });
});

describe("photos through the subscription CLIs", () => {
  /** A fake CLI that logs its arguments and stdin, copies any --image file, and prints `out`. */
  function fake(out: object[]) {
    const dir = mkdtempSync(join(tmpdir(), "fake-cli-img-"));
    const bin = join(dir, "cli.mjs");
    writeFileSync(
      bin,
      `#!${process.execPath}
import { readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const files = args.filter((a) => a.startsWith("--image=")).map((a) => a.slice(8));
writeFileSync(${JSON.stringify(join(dir, "log.json"))}, JSON.stringify({ args, stdin: readFileSync(0, "utf8"), files, data: files.map((f) => readFileSync(f).toString("base64")) }));
for (const e of ${JSON.stringify(out)}) console.log(JSON.stringify(e));
`,
    );
    chmodSync(bin, 0o755);
    const bridge = new CopilotMcpBridge();
    cleanups.push(async () => {
      await bridge.close();
      rmSync(dir, { recursive: true, force: true });
    });
    const deps: CliDeps = { bridge: () => bridge, workDir: join(dir, "work"), env: { PATH: process.env["PATH"] ?? "", CLAUDE_BIN: bin, CODEX_BIN: bin } };
    return { deps, log: () => JSON.parse(readFileSync(join(dir, "log.json"), "utf8")) as { args: string[]; stdin: string; files: string[]; data: string[] } };
  }
  const turn = { system: "S", tools: [], signal: undefined, onText: () => undefined };

  it("Claude Code gets them in a stream-json message on stdin", async () => {
    const f = fake([{ type: "result", subtype: "success", is_error: false, result: "ok", stop_reason: "end_turn", session_id: "s1" }]);
    const p = new ClaudeCodeProvider({ model: undefined, deps: f.deps });
    await p.turn({ ...turn, history: p.userMessage("What?", "CTX", [photo]) });
    const log = f.log();
    expect(log.args[log.args.indexOf("--input-format") + 1]).toBe("stream-json");
    expect(JSON.parse(log.stdin)).toEqual({
      type: "user",
      message: { role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/jpeg", data: B64 } }, { type: "text", text: "CTX\n\nWhat?" }] },
    });
    // the next message, with none: plain text again
    await p.turn({ ...turn, history: [...p.userMessage("What?", "CTX", [photo]), { role: "assistant", cli: "claude", sessionId: "s1", text: "ok" }, ...p.userMessage("Thanks", undefined)] });
    expect(f.log().args).not.toContain("--input-format");
    expect(f.log().stdin).toBe("Thanks");
  });

  it("Codex gets them as files that are gone after the turn, also when it resumes", async () => {
    const f = fake([{ type: "thread.started", thread_id: "t1" }, { type: "turn.completed" }]);
    const p = new CodexProvider({ model: undefined, deps: f.deps });
    await p.turn({ ...turn, history: [{ role: "assistant", cli: "codex", sessionId: "t1", text: "" }, ...p.userMessage("What?", undefined, [photo])] });
    const log = f.log();
    expect(log.args.slice(-4)).toEqual(["resume", "t1", `--image=${log.files[0]}`, "-"]);
    expect(log.data).toEqual([B64]);
    expect(log.stdin).toBe("What?");
    expect(existsSync(log.files[0]!)).toBe(false);
  });
});
