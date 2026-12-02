import { describe, expect, it } from "vitest";
import { DEFAULT_LAYOUTS, hydrate, migrateLayouts, migratePreset, migrateTab, stripTabs, visibleTab } from "../src/ui.ts";

describe("saved layout migration (z1.ui.v1)", () => {
  it("maps the old presets to Operate / Prepare / Review", () => {
    expect(migratePreset("run")).toBe("operate");
    expect(migratePreset("plan")).toBe("operate");
    expect(migratePreset("setup")).toBe("prepare");
    expect(migratePreset("inspect")).toBe("review");
    expect(migratePreset("review")).toBe("review");
    expect(migratePreset("bogus")).toBe("operate");
    expect(migratePreset(undefined)).toBe("operate");
    expect(migratePreset(3)).toBe("operate");
  });

  it("folds the old Setup and Run tabs into Part, keeps known tabs, drops junk", () => {
    expect(migrateTab("setup")).toBe("part");
    expect(migrateTab("run")).toBe("part");
    expect(migrateTab("camera")).toBe("camera");
    expect(migrateTab("part")).toBe("part");
    expect(migrateTab("nope")).toBeUndefined();
    expect(migrateTab(undefined)).toBeUndefined();
  });

  it("carries sizes and peeks from old presets, with tabs migrated", () => {
    const saved = {
      setup: { wi: 400, wr: 450, rc: 0.5, peekInstrument: false, peekCopilot: true, peekOther: false, tab: "setup", split: "run" },
      inspect: { wi: 300, wr: 700, rc: 0.3, peekInstrument: true, peekCopilot: false, peekOther: false, tab: "journal", split: "camera" },
    };
    const out = migrateLayouts(saved, "setup");
    expect(out.prepare).toEqual({ wi: 400, wr: 450, rc: 0.5, peekInstrument: false, peekCopilot: true, peekOther: false, tab: "part", split: undefined });
    expect(out.review).toMatchObject({ wi: 300, wr: 700, tab: "journal", split: "camera" });
    expect(out.operate).toEqual(DEFAULT_LAYOUTS.operate);
  });

  it("Operate takes the old layout that was in use: plan by default, run when run was selected", () => {
    const saved = { plan: { wi: 331, tab: "journal" }, run: { wi: 332, tab: "camera" } };
    expect(migrateLayouts(saved, "plan").operate).toMatchObject({ wi: 331, tab: "journal" });
    expect(migrateLayouts(saved, "inspect").operate).toMatchObject({ wi: 331, tab: "journal" });
    expect(migrateLayouts(saved, "run").operate).toMatchObject({ wi: 332, tab: "camera" });
    expect(migrateLayouts({ run: { wi: 333 } }, "setup").operate).toMatchObject({ wi: 333 });
  });

  it("prefers layouts already saved under the new ids", () => {
    const saved = { operate: { wi: 350, tab: "console" }, plan: { wi: 999 } };
    expect(migrateLayouts(saved, "operate").operate).toMatchObject({ wi: 350, tab: "console" });
  });

  it("ignores bad values field by field", () => {
    const out = migrateLayouts({ review: { wi: "wide", rc: Number.NaN, peekOther: "yes", tab: 7, split: "review" } }, "review");
    expect(out.review).toEqual(DEFAULT_LAYOUTS.review);
    expect(migrateLayouts(null, undefined)).toEqual(DEFAULT_LAYOUTS);
    expect(migrateLayouts([1, 2], undefined)).toEqual(DEFAULT_LAYOUTS);
  });

  it("drops a split that equals the main tab after migration", () => {
    expect(migrateLayouts({ setup: { tab: "run", split: "setup" } }, undefined).prepare.split).toBeUndefined();
  });

  it("hydrates a whole old save, and junk to the defaults", () => {
    const h = hydrate({ theme: "light", preset: "inspect", layouts: { inspect: { tab: "setup" } }, bedView: "3d", layers: { toolpath: false } });
    expect(h.theme).toBe("light");
    expect(h.preset).toBe("review");
    expect(h.layouts.review.tab).toBe("part");
    expect(h.bedView).toBe("3d");
    expect(h.layers.toolpath).toBe(false);
    expect(h.layers.stock).toBe(true);
    const d = hydrate("garbage");
    expect(d.preset).toBe("operate");
    expect(d.theme).toBe("system");
    expect(d.layouts).toEqual(DEFAULT_LAYOUTS);
  });

  it("Operate is the default: Copilot open with the side tabs under it, on Files", () => {
    const op = DEFAULT_LAYOUTS.operate;
    expect(op.peekCopilot).toBe(false);
    expect(op.peekOther).toBe(false);
    expect(op.rc).toBeGreaterThan(0.5);
    expect(op.tab).toBe("files");
  });
});

describe("side tabs", () => {
  it("shows Files, Console, Journal, plus Part only while a Part is open", () => {
    expect(stripTabs(false)).toEqual(["files", "console", "journal"]);
    expect(stripTabs(true)).toEqual(["files", "console", "journal", "part"]);
  });

  it("a saved Part tab falls back to Files when no Part is open", () => {
    expect(visibleTab("part", false)).toBe("files");
    expect(visibleTab("part", true)).toBe("part");
    expect(visibleTab("camera", false)).toBe("camera");
  });
});
