import { describe, expect, it } from "vitest";
import type { MachineStatus } from "@spindlemate/protocol";
import { activeTool, changeBlock, changeExplain, quickPicks, toolActionBlock, toolName, waitingFor } from "../src/tools.ts";

const st = (state: string, tool: number, target = -1): MachineStatus => ({ state, tool: { number: tool, tlo: 1.5, extra: [target] } }) as unknown as MachineStatus;
const ok = { status: st("Idle", 1), homed: true, jobActive: false, motionBlock: undefined };

describe("tool menu rules", () => {
  it("names the probes", () => {
    expect(toolName(0)).toBe("wired probe (T0)");
    expect(toolName(9999)).toBe("3D probe (T9999)");
    expect(toolName(3)).toBe("T3");
    expect(toolName(-1)).toBe("no tool (T-1)");
  });

  it("knows what the machine waits for, and prefers live status over the last read", () => {
    expect(waitingFor(st("Tool", -1, 3))).toBe(3);
    expect(waitingFor(st("Idle", 3))).toBeUndefined();
    expect(activeTool(st("Tool", -1, 3), 1)).toBe(-1);
    expect(activeTool(undefined, 2)).toBe(2);
  });

  it("blocks changes when they can't run", () => {
    expect(toolActionBlock(ok)).toBeUndefined();
    expect(toolActionBlock({ ...ok, homed: false })).toMatch(/Home the machine first/);
    expect(toolActionBlock({ ...ok, jobActive: true })).toMatch(/job is active/);
    expect(toolActionBlock({ ...ok, status: st("Run", 1) })).toMatch(/must be Idle/);
    expect(toolActionBlock({ ...ok, motionBlock: "Read-only" })).toBe("Read-only");
    expect(changeBlock(1, 1, ok)).toMatch(/already in the spindle/);
    expect(changeBlock(100, 1, ok)).toMatch(/T1 to T99/);
    expect(changeBlock(9999, 1, ok)).toBeUndefined();
  });

  it("explains the probes' extra needs, and offers probes then the file's tools", () => {
    expect(changeExplain(9999)).toMatch(/Put the 3D probe in the spindle.*charge it and switch it on.*alarm 12/);
    expect(changeExplain(0)).toMatch(/wired probe.*Plug in its cable first/);
    expect(changeExplain(3)).toMatch(/Put T3 in the spindle, then press Continue/);
    expect(quickPicks([3, 1, 3, 0])).toEqual([0, 9999, 3, 1]);
  });
});
