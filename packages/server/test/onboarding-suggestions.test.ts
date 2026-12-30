import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Suggestion } from "@spindlemate/protocol";
import { analyzeGcode } from "../src/analyze.js";
import { Library } from "../src/library.js";
import { Settings } from "../src/settings.js";
import { Store, type EventRow } from "../src/store.js";
import { libraryLookup } from "../src/onboarding/service.js";
import { SuggestionEngine, type PartInfo } from "../src/onboarding/suggestions.js";
import { defaultSpan, sessionTimeline } from "../src/onboarding/timeline.js";
import { addM4Files, at, Journal, m4Journal } from "./fixtures/m4-session.js";

function rig(o: { store?: Store; runActive?: boolean; parts?: Record<string, PartInfo>; rows?: () => EventRow[] } = {}) {
  const store = o.store ?? new Store(":memory:");
  const settings = new Settings(store.db);
  const library = new Library(store.db, mkdtempSync(join(tmpdir(), "mc-lib-")), analyzeGcode);
  const changes: Suggestion[][] = [];
  let rows: EventRow[] = [];
  const engine = new SuggestionEngine({
    db: store.db,
    features: () => settings.get("features"),
    setFeatures: (f) => settings.set("features", f),
    runActive: () => o.runActive ?? false,
    partInfo: (id) => o.parts?.[id],
    span: (t) => defaultSpan(sessionTimeline((o.rows?.() ?? rows).filter((r) => r.ts <= t), { library: libraryLookup(library) })),
    onChange: (l) => changes.push(l),
  });
  const feed = (rs: EventRow[]) => {
    rows = rs;
    for (const r of rs) engine.ingest(r);
  };
  return { store, settings, library, engine, changes, feed };
}

const by = (list: Suggestion[], t: Suggestion["trigger"]) => list.filter((s) => s.trigger === t);

describe("suggestions: the M4 session", () => {
  it("file_repeat: the first file again (piece 2), citing the times and what ran in between; context = the session span", () => {
    const r = rig();
    const j = m4Journal(addM4Files(r.library));
    r.feed(j.rows);
    const rep = by(r.engine.list(), "file_repeat");
    expect(rep).toHaveLength(1); // op2 repeated at 11:00, then op1 at 11:05 replaced it: one live per trigger
    expect(rep[0]).toMatchObject({
      title: "Running this file again?",
      body: "You ran bracket-op1-face-profile.nc at 10:12 and 11:05, and op2-flip-face in between. Save them as a Part and I'll keep the files, the setups and the steps between them together, and count pieces.",
      context: { from: at(9, 58), to: at(11, 3) },
    });
    expect(rep[0]!.actions.map((a) => [a.label, a.kind, a.primary])).toEqual([
      ["Make a Part from today", "draft_session", true],
      ["What's a Part?", "open_concept", false],
      ["Not now", "dismiss", false],
      ["Don't suggest this", "never", false],
    ]);
  });

  it("multi_file_session: two files with a probe in between, same day", () => {
    const r = rig();
    r.feed(m4Journal(addM4Files(r.library)).rows);
    expect(by(r.engine.list(), "multi_file_session")[0]?.body).toBe(
      "Today you ran bracket-op1-face-profile.nc at 10:12 and bracket-op2-flip-face.nc at 10:48, with a probe at 10:46 in between. That looks like one process in several files. Save it as steps?",
    );
    // The typed offset came 12 min after the probe: not "within 10 min".
    expect(by(r.engine.list(), "probe_then_typed_offset")).toEqual([]);
    expect(r.changes.length).toBeGreaterThan(0);
    expect(r.changes[r.changes.length - 1]).toEqual(r.engine.list());
  });

  it("held back while a Part run is active, and up again when it ends", () => {
    const o = { runActive: false };
    const r = rig(o);
    r.feed(m4Journal(addM4Files(r.library)).rows);
    const before = r.engine.list();
    expect(before.length).toBeGreaterThan(0);
    o.runActive = true;
    r.engine.runChanged();
    expect(r.changes.at(-1)).toEqual([]);
    o.runActive = false;
    r.engine.runChanged();
    expect(r.changes.at(-1)).toEqual(before);
  });

  it("no file_repeat while a Part run is active, or for a Part run's own plays", () => {
    const r = rig({ runActive: true });
    r.feed(m4Journal(addM4Files(r.library)).rows);
    expect(by(r.engine.list(), "file_repeat")).toEqual([]);
    const r2 = rig();
    const f = addM4Files(r2.library);
    const j = new Journal().play(at(9, 0), f.op1, 1);
    j.rows.forEach((x) => x.type === "file.play" && Object.assign(x.payload as object, { partRun: true }));
    j.play(at(9, 10), f.op1, 1);
    r2.feed(j.rows);
    expect(by(r2.engine.list(), "file_repeat")).toEqual([]);
  });
});

describe("suggestions: other triggers", () => {
  it("probe_then_typed_offset: a probe, then a hand-typed G10 L20 with a number within 10 min", () => {
    const r = rig();
    const j = new Journal().cmd(at(9, 0), "G38.2 Z-10 F100").cmd(at(9, 1), "G10 L20 P0 Z0").cmd(at(9, 5), "G10 L20 P0 Z-0.1");
    r.feed(j.rows);
    const s = by(r.engine.list(), "probe_then_typed_offset");
    expect(s).toHaveLength(1);
    expect(s[0]!.body).toBe("You probed at 09:00, then typed G10 L20 P0 Z-0.1 at 09:05. Next time I can work that change out (from the probe, or from a measurement you type) and show it before applying it.");
    expect(s[0]!.context).toMatchObject({ at: at(9, 5) });
    expect(s[0]!.actions.map((a) => a.kind)).toEqual(["draft_session", "open_journal", "dismiss", "never"]);
  });

  it("probe_then_typed_offset ignores zeros, late writes, and writes not typed by hand", () => {
    const r = rig();
    r.feed(new Journal().cmd(at(9, 0), "G38.2 Z-10 F100").cmd(at(9, 1), "G10 L20 P0 Z0").cmd(at(9, 20), "G10 L20 P0 Z-0.1").cmd(at(9, 21), "G38.2 Z-5").cmd(at(9, 22), "G10 L20 P0 Z-0.2", "mcp").rows);
    expect(by(r.engine.list(), "probe_then_typed_offset")).toEqual([]);
  });

  it("repo_without_process: an opened Part with G-code but no process.yaml", () => {
    const r = rig({ parts: { cup: { name: "menorah-cup", hasProcess: false, gcode: 9, readme: true }, done: { name: "x", hasProcess: true, gcode: 3, readme: false } } });
    r.engine.partOpened("done");
    expect(r.engine.list()).toEqual([]);
    r.engine.partOpened("cup");
    expect(r.engine.list()).toEqual([
      expect.objectContaining({
        trigger: "repo_without_process",
        title: "Draft steps for menorah-cup?",
        body: "This repo has 9 G-code files and a README, but no steps yet. I can draft them from the README and the files: setups, probing, the order to run them. Nothing is saved until you check it.",
        context: { partId: "cup" },
      }),
    ]);
    expect(r.engine.list()[0]!.actions[0]).toEqual({ id: "primary", label: "Draft steps", kind: "draft_part", primary: true });
  });

  it("manual_tool_calibrate: M491 typed after a tool change", () => {
    const r = rig();
    r.feed(new Journal().add(at(9, 0), "server", "notify", { level: "warning", title: "Tool change needed", body: "Tool 3" }).cmd(at(9, 2), "M491").rows);
    expect(by(r.engine.list(), "manual_tool_calibrate")[0]?.body).toBe(
      "You swapped to T3 at 09:00 and measured it by hand (M491) at 09:02. In a Part's steps I can do that after each swap, so you don't have to remember.",
    );
    const r2 = rig();
    r2.feed(new Journal().cmd(at(9, 2), "M491").rows);
    expect(r2.engine.list()).toEqual([]);
  });
});

describe("suggestions: rules", () => {
  const twoPlays = (lib: Library) => {
    const f = addM4Files(lib);
    return new Journal().cmd(at(9, 0), "$H").play(at(9, 1), f.op1, 1).play(at(9, 5), f.op1, 1).rows;
  };

  it("nothing while features.suggestions is off; the list is empty", () => {
    const r = rig();
    r.settings.set("features", { suggestions: false, neverSuggest: [], aiMarksSteps: false, showGcode: false, aiCodes: true, codePush: "controller", codeNetwork: true, codeAsk: "never" });
    r.feed(twoPlays(r.library));
    expect(r.engine.list()).toEqual([]);
    expect(r.changes).toEqual([]);
  });

  it("never: adds the trigger to neverSuggest and hides it; later ones aren't offered", () => {
    const r = rig();
    r.feed(twoPlays(r.library));
    const s = r.engine.list()[0]!;
    expect(r.engine.act(s.id, "never")).toBe("never");
    expect(r.settings.get("features").neverSuggest).toEqual(["file_repeat"]);
    expect(r.engine.list()).toEqual([]);
    const f = addM4Files(r.library);
    r.feed(new Journal().play(at(12, 0), f.op2, 1).play(at(12, 5), f.op2, 1).rows);
    expect(r.engine.list()).toEqual([]);
  });

  it("dismiss hides it, survives a restart (journal replay), and a new occurrence still shows", () => {
    const store = new Store(":memory:");
    const r = rig({ store });
    const rows = twoPlays(r.library);
    r.feed(rows);
    const s = r.engine.list()[0]!;
    expect(r.engine.act(s.id, "later")).toBe("dismiss");
    expect(r.engine.list()).toEqual([]);
    expect(() => r.engine.act(s.id, "later")).toThrow(/gone/);
    // Restart: a new engine on the same database replays the journal.
    const again = rig({ store });
    again.engine.replay(rows);
    expect(again.engine.list()).toEqual([]);
    const f = addM4Files(again.library);
    again.feed([...rows, ...new Journal().play(at(13, 0), f.op2, 1).play(at(13, 5), f.op2, 1).rows.map((x) => ({ ...x, id: x.id + 1000 }))]);
    expect(by(again.engine.list(), "file_repeat")).toHaveLength(1);
  });

  it("acting on the primary action consumes it; open_concept keeps it", () => {
    const r = rig();
    r.feed(twoPlays(r.library));
    const s = r.engine.list()[0]!;
    expect(r.engine.act(s.id, "concept")).toBe("open_concept");
    expect(r.engine.list()).toHaveLength(1);
    expect(r.engine.act(s.id, "primary")).toBe("draft_session");
    expect(r.engine.list()).toEqual([]);
  });
});
