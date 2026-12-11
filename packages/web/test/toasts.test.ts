import { beforeEach, describe, expect, it } from "vitest";
import { toastLifetime } from "../src/components/Toasts.tsx";
import { addToast, resolveToasts, useStore } from "../src/store.ts";

describe("toasts", () => {
  beforeEach(() => useStore.setState({ toasts: [] }));

  it("a newer toast with the same topic replaces the older one; resolving takes it down", () => {
    addToast({ level: "warning", title: "Plan paused: a", body: undefined, topic: "plan:1" });
    addToast({ level: "info", title: "File loaded", body: undefined });
    addToast({ level: "error", title: "Plan failed: a", body: undefined, topic: "plan:1" });
    expect(useStore.getState().toasts.map((t) => t.title)).toEqual(["File loaded", "Plan failed: a"]);
    resolveToasts("plan:1");
    expect(useStore.getState().toasts.map((t) => t.title)).toEqual(["File loaded"]);
  });

  it("an error with a topic waits for its condition to clear; one without goes after a while", () => {
    expect(toastLifetime({ level: "warning", topic: "run:1" })).toBe(6000);
    expect(toastLifetime({ level: "error", topic: "run:1" })).toBeUndefined();
    expect(toastLifetime({ level: "error", topic: undefined })).toBe(20_000);
    expect(toastLifetime({ level: "error", topic: undefined, sticky: true })).toBeUndefined();
  });
});
