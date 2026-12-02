import { describe, expect, it } from "vitest";
import { Store } from "../src/store.js";
import { DEMO_PROCESS_YAML } from "../src/projects/demo.js";
import { contentHash, parseProcessYaml, processFiles, processToYaml, ProcessError, ProcessVersions } from "../src/projects/process.js";

describe("process.yaml", () => {
  it("parses the demo menorah process with shorthands and defaults", () => {
    const p = parseProcessYaml(DEMO_PROCESS_YAML, "menorah-insert");
    expect(p.id).toBe("menorah-insert:main");
    expect(p.partId).toBe("menorah-insert");
    expect(p.ops.map((o) => `${o.label}:${o.kind}`)).toEqual(["Op 10:cut", "Op 20:manual", "Op 30:align", "Op 40:probe", "Op 50:cut", "Op 60:measure", "Op 70:adjust", "Op 80:cut"]);
    expect(p.setups.map((s) => `${s.id}:${s.wcs}`)).toEqual(["setup1:G54", "setup2:G55"]);
    const op10 = p.ops[0]!;
    expect(op10.requires).toEqual([{ kind: "idle" }, { kind: "homed" }, { kind: "tool", tool: 1 }]);
    const align = p.ops[2]!;
    if (align.kind !== "align") throw new Error("expected align");
    expect(align.maxRounds).toBe(6);
    expect(align.passIf[0]).toEqual({ label: "runout ≤ 0.05 mm", expr: "magnitude <= 0.05" });
    expect(align.measure.routine).toBe("rotaryRunout");
    const m = p.ops[5]!;
    if (m.kind !== "measure") throw new Error("expected measure");
    expect(m.features[0]).toMatchObject({ name: "stem_d", nominal: 20.6, tolMinus: 0.03, tolPlus: 0.03, unit: "mm" });
    expect(processFiles(p).map((f) => f.path)).toEqual(["gcode/menorah-setup1-dish-hole.nc", "gcode/menorah-setup2-rough.nc", "gcode/menorah-setup2-finish.nc"]);
  });

  it("round-trips through processToYaml", () => {
    const p = parseProcessYaml(DEMO_PROCESS_YAML, "menorah-insert");
    const again = parseProcessYaml(processToYaml(p), "menorah-insert");
    expect(again).toEqual(p);
  });

  const bad: [string, string, RegExp][] = [
    ["missing name", "ops: [{ id: op10, title: x, kind: manual, checklist: [a] }]", /name/],
    ["bad kind", "name: x\nops: [{ id: op10, title: x, kind: drill }]", /ops\[0\] \(op10\)\.kind/],
    ["probe needs routine or plan", "name: x\nops: [{ id: op10, title: x, kind: probe }]", /exactly one of routine or plan/],
    ["duplicate op id", "name: x\nops: [{ id: op10, title: a, kind: manual, checklist: [a] }, { id: op10, title: b, kind: manual, checklist: [b] }]", /duplicate op id/],
    ["unknown setup", "name: x\nops: [{ id: op10, title: a, kind: manual, setup: nope, checklist: [a] }]", /unknown setup "nope"/],
    [
      "two setups on one WCS (incident 11)",
      "name: x\nsetups: [{ id: s1, wcs: G54 }, { id: s2, wcs: G54 }]\nops: [{ id: op10, title: a, kind: manual, checklist: [a] }]",
      /s2 shares G54 with s1 but never zeroes it/,
    ],
    ["bad gate expression", "name: x\nops: [{ id: op10, title: a, kind: manual, checklist: [a], passIf: ['1 +'] }]", /passIf: .*end of expression/],
    ["ref to a later op", "name: x\nops: [{ id: op10, title: a, kind: adjust, changes: [{ target: G54.Z, expr: op20.d }] }, { id: op20, title: b, kind: manual, checklist: [a] }]", /op20 is not an earlier op/],
    ["file outside the repo", "name: x\nops: [{ id: op10, title: a, kind: cut, file: ../etc/passwd }]", /inside the part repo/],
    ["op id unusable in expressions", "name: x\nops: [{ id: op-10, title: a, kind: manual, checklist: [a] }]", /letters, digits/],
    ["not yaml", "name: [x", /not valid YAML/],
  ];
  for (const [name, text, re] of bad) {
    it(`rejects: ${name}`, () => {
      expect(() => parseProcessYaml(text, "p")).toThrow(ProcessError);
      expect(() => parseProcessYaml(text, "p")).toThrow(re);
    });
  }
});

describe("ProcessVersions", () => {
  it("creates a new version only when the content or file md5s change", () => {
    const store = new Store(":memory:");
    const v = new ProcessVersions(store.db);
    const p = parseProcessYaml(DEMO_PROCESS_YAML, "menorah-insert");
    const files = { "gcode/menorah-setup1-dish-hole.nc": "a", "gcode/menorah-setup2-rough.nc": "b", "gcode/menorah-setup2-finish.nc": "c" };
    const v1 = v.record(p, { commit: "aaaaaaa", files });
    expect(v1).toMatchObject({ created: true, process: { version: 1 } });
    expect(v.record(p, { commit: "bbbbbbb", files }).created).toBe(false);
    expect(v.meta(p.id, 1)?.commit).toBe("bbbbbbb");
    const v2 = v.record(p, { commit: "ccccccc", files: { ...files, "gcode/menorah-setup2-rough.nc": "b2" } });
    expect(v2).toMatchObject({ created: true, process: { version: 2 } });
    const edited = { ...p, name: "Menorah insert (v2)" };
    expect(v.record(edited, { commit: "ddddddd", files: { ...files, "gcode/menorah-setup2-rough.nc": "b2" } }).process.version).toBe(3);
    expect(v.latest(p.id)?.version).toBe(3);
    expect(v.get(p.id, 1)?.name).toBe("Menorah insert");
    expect(v.forPart("menorah-insert").map((x) => x.version)).toEqual([3]);
    expect(contentHash({ ...p, version: 7 }, files)).toBe(contentHash(p, files));
    store.close();
  });
});
