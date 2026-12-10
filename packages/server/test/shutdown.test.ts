import { describe, expect, it } from "vitest";
import { waitForQuiet } from "../src/shutdown.js";

describe("waitForQuiet", () => {
  it("stops at once when nothing is busy", async () => {
    const logs: string[] = [];
    expect(await waitForQuiet({ busy: () => [], maxMs: 1000, log: (m) => logs.push(m) })).toBe("quiet");
    expect(logs).toEqual([]);
  });

  it("waits for the work to finish, and says what it waits for", async () => {
    let left = 3;
    const logs: string[] = [];
    const r = await waitForQuiet({ busy: () => (left-- > 0 ? ["plan \"Face\" is running a step"] : []), maxMs: 5000, pollMs: 5, log: (m) => logs.push(m) });
    expect(r).toBe("quiet");
    expect(logs).toEqual(['Waiting to stop until this finishes: plan "Face" is running a step. Stop again to stop now.']);
  });

  it("gives up after maxMs", async () => {
    const logs: string[] = [];
    expect(await waitForQuiet({ busy: () => ["upload"], maxMs: 20, pollMs: 5, log: (m) => logs.push(m) })).toBe("timeout");
    expect(logs.at(-1)).toMatch(/^Stopping anyway after 0 s: upload$/);
  });

  it("a second signal stops now", async () => {
    let force!: () => void;
    const forced = new Promise<void>((r) => (force = r));
    setTimeout(() => force(), 15);
    expect(await waitForQuiet({ busy: () => ["copilot"], maxMs: 5000, pollMs: 5, log: () => undefined, force: forced })).toBe("forced");
  });
});
