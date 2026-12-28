import { describe, expect, it } from "vitest";
import type { CopilotDisplayMessage } from "@spindlemate/protocol";
import { chatBlocks, toolFailed, toolNames } from "../src/components/copilot/chatBlocks.ts";

const msg = (id: string, role: CopilotDisplayMessage["role"], text = "", toolName?: string): CopilotDisplayMessage => ({ id, ts: 0, role, text, toolName, planId: undefined });
const tool = (id: string, name: string, text = `${name}: ok`) => msg(id, "tool", text, name);
const shape = (ms: CopilotDisplayMessage[], live = false) => chatBlocks(ms, live).map((b) => (b.kind === "tools" ? b.calls.map((c) => c.id).join("+") : b.message.id));

describe("chatBlocks", () => {
  it("folds consecutive tool calls; anything between them starts a new block", () => {
    expect(shape([msg("u", "user"), tool("a", "x"), tool("b", "x"), msg("m", "assistant"), tool("c", "y")])).toEqual(["u", "a+b", "m", "c"]);
  });

  it("keeps a block's key from its first call to after the reply", () => {
    const u = msg("u", "user");
    const key = (ms: CopilotDisplayMessage[], live: boolean) => chatBlocks(ms, live).find((b) => b.kind === "tools")?.key;
    const first = key([u], true);
    expect(first).toBeDefined();
    expect(key([u, tool("a", "x")], true)).toBe(first);
    expect(key([u, tool("a", "x"), tool("b", "x"), msg("m", "assistant")], false)).toBe(first);
  });

  it("adds no block when nothing is running", () => {
    expect(shape([msg("u", "user")])).toEqual(["u"]);
    expect(shape([])).toEqual([]);
  });

  it("knows failures from output that only mentions one", () => {
    expect(toolFailed(tool("a", "part_run", "part_run failed: exit 1"))).toBe(true);
    expect(toolFailed(tool("a", "propose_plan", "Plan rejected by the safety check: too deep"))).toBe(true);
    expect(toolFailed(tool("a", "part_read", "part_read: # the last cut failed: tool broke"))).toBe(false);
  });

  it("names the tools once each", () => {
    expect(toolNames([tool("a", "part_read"), tool("b", "part_run"), tool("c", "part_read")])).toBe("part_read ×2, part_run");
  });
});
