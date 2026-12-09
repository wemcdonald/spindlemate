import { describe, expect, it } from "vitest";
import { DEFAULT_LAYOUT, hydrate, migrateSavedLayout, migrateTab, stripTabs, visibleTab } from "../src/ui.ts";

describe("saved layout migration (z1.ui.v1)", () => {
  it("folds the old Setup and Run tabs into Part, keeps known tabs, drops junk", () => {
    expect(migrateTab("setup")).toBe("part");
    expect(migrateTab("run")).toBe("part");
    expect(migrateTab("camera")).toBe("camera");
    expect(migrateTab("part")).toBe("part");
    expect(migrateTab("nope")).toBeUndefined();
    expect(migrateTab(undefined)).toBeUndefined();
  });

  it("a save from the layout presets keeps the layout of the preset in use, so nothing moves", () => {
    const layouts = {
      operate: { wi: 340, tab: "console" },
      review: { wi: 300, wr: 700, rc: 0.3, peekInstrument: true, peekCopilot: false, peekOther: false, tab: "journal", split: "camera" },
    };
    expect(migrateSavedLayout({ preset: "review", layouts })).toEqual({ wi: 300, wr: 700, rc: 0.3, peekInstrument: true, peekCopilot: false, peekOther: false, tab: "journal", split: "camera" });
    expect(migrateSavedLayout({ preset: "operate", layouts })).toMatchObject({ wi: 340, tab: "console" });
    // a preset with nothing saved: the default
    expect(migrateSavedLayout({ preset: "prepare", layouts })).toEqual(DEFAULT_LAYOUT);
  });

  it("older saves (run / plan / setup / inspect) too, with their tabs folded in", () => {
    expect(migrateSavedLayout({ preset: "setup", layouts: { setup: { wi: 400, tab: "setup", split: "run" } } })).toMatchObject({ wi: 400, tab: "part", split: undefined });
    expect(migrateSavedLayout({ preset: "run", layouts: { plan: { wi: 331 }, run: { wi: 332 } } })).toMatchObject({ wi: 332 });
    expect(migrateSavedLayout({ preset: "plan", layouts: { run: { wi: 333 } } })).toMatchObject({ wi: 333 });
  });

  it("prefers the new single layout, and ignores bad values field by field", () => {
    expect(migrateSavedLayout({ layout: { wi: 350, tab: "console" }, preset: "review", layouts: { review: { wi: 999 } } })).toMatchObject({ wi: 350, tab: "console" });
    expect(migrateSavedLayout({ layout: { wi: "wide", rc: Number.NaN, peekOther: "yes", tab: 7 } })).toEqual(DEFAULT_LAYOUT);
    expect(migrateSavedLayout({ layouts: [1, 2] })).toEqual(DEFAULT_LAYOUT);
  });

  it("hydrates a whole old save, and junk to the defaults", () => {
    const h = hydrate({ theme: "light", preset: "inspect", layouts: { inspect: { tab: "setup" } }, bedView: "3d", layers: { toolpath: false } });
    expect(h.theme).toBe("light");
    expect(h.layout.tab).toBe("part");
    expect(h.bedView).toBe("3d");
    expect(h.layers.toolpath).toBe(false);
    expect(h.layers.stock).toBe(true);
    const d = hydrate("garbage");
    expect(d.theme).toBe("system");
    expect(d.layout).toEqual(DEFAULT_LAYOUT);
  });

  it("the default: Copilot open with the side tabs under it, on Files", () => {
    expect(DEFAULT_LAYOUT.peekCopilot).toBe(false);
    expect(DEFAULT_LAYOUT.peekOther).toBe(false);
    expect(DEFAULT_LAYOUT.rc).toBeGreaterThan(0.5);
    expect(DEFAULT_LAYOUT.tab).toBe("files");
  });
});

describe("side tabs", () => {
  it("shows every tool, with Part first only while a Part is open", () => {
    expect(stripTabs(false)).toEqual(["files", "console", "journal", "tools", "probe", "camera"]);
    expect(stripTabs(true)).toEqual(["part", "files", "console", "journal", "tools", "probe", "camera"]);
  });

  it("a saved Part tab falls back to Files when no Part is open", () => {
    expect(visibleTab("part", false)).toBe("files");
    expect(visibleTab("part", true)).toBe("part");
    expect(visibleTab("camera", false)).toBe("camera");
  });
});
