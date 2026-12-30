import { describe, expect, it } from "vitest";
import { Store } from "../src/store.js";
import { DEMO_PROCESS_YAML } from "../src/projects/demo.js";
import { contentHash, issueLine, parseProcessYaml, processFiles, processToYaml, ProcessError, ProcessVersions } from "../src/projects/process.js";

describe("process.yaml", () => {
  it("parses the demo menorah process with shorthands and defaults", () => {
    const p = parseProcessYaml(DEMO_PROCESS_YAML, "menorah-insert");
    expect(p.id).toBe("menorah-insert:main");
    expect(p.partId).toBe("menorah-insert");
    expect(p.ops.map((o) => `${o.label}:${o.kind}`)).toEqual(["A1:cut", "B1:manual", "B2:align", "B3:probe", "B4:cut", "B5:measure", "B6:adjust", "B7:cut"]);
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
    ["missing name", "ops: [{ id: op10, title: x, kind: manual, checklist: [a] }]", /^- Process: The name is missing\. Give it a name\.$/m],
    ["bad kind", "name: x\nops: [{ id: op10, title: x, kind: drill }]", /Step 1 \(op10\) "x": "drill" isn't a kind of step\. Use one of: cut, probe/],
    ["probe needs routine or plan", "name: x\nops: [{ id: op10, title: x, kind: probe }]", /Step 1 \(op10\) "x": Pick a built-in probe routine, or add your own probe moves\./],
    ["duplicate op id", "name: x\nops: [{ id: op10, title: a, kind: manual, checklist: [a] }, { id: op10, title: b, kind: manual, checklist: [b] }]", /Step 2 \(op10\) "b": Another step already has the id "op10"/],
    ["unknown setup", "name: x\nops: [{ id: op10, title: a, kind: manual, setup: nope, checklist: [a] }]", /It's in setup "nope", which doesn't exist/],
    [
      "two setups on one WCS (incident 11)",
      "name: x\nsetups: [{ id: s1, name: Vise, wcs: G54 }, { id: s2, wcs: G54 }]\nops: [{ id: op10, title: a, kind: manual, checklist: [a] }]",
      /- setups: s2 shares G54 with Vise but never zeroes it\. Add a probe step, or give s2 its own WCS\./,
    ],
    ["bad gate expression", "name: x\nops: [{ id: op10, title: a, kind: manual, checklist: [a], passIf: ['1 +'] }]", /The pass-if check "1 \+" isn't a valid expression \(.*end of expression.*\)/],
    [
      "ref to a later op",
      "name: x\nops: [{ id: op10, title: a, kind: adjust, changes: [{ target: G54.Z, expr: op20.d }] }, { id: op20, title: b, kind: manual, checklist: [a] }]",
      /Step 1 \(op10\) "a": The change to G54\.Z uses op20\.d, but op20 is step 2, which comes later\. A step can only use values from steps before it\./,
    ],
    ["ref to a missing op", "name: x\nops: [{ id: op10, title: a, kind: adjust, changes: [{ target: G54.Z, expr: op99.d }] }]", /but there's no step op99/],
    ["file outside the repo", "name: x\nops: [{ id: op10, title: a, kind: cut, file: ../etc/passwd }]", /The file "\.\.\/etc\/passwd" is outside the Part's folder/],
    ["op id unusable in expressions", "name: x\nops: [{ id: op-10, title: a, kind: manual, checklist: [a] }]", /The id "op-10" can't be used in expressions/],
    ["empty title and checklist", "name: x\nops: [{ id: op10, title: '', kind: manual, checklist: [] }]", /Step 1 \(op10\): The title is empty\. Give the step a short name\.[\s\S]*The checklist is empty\. Add at least one item\./],
    ["no steps", "name: x\nops: []", /The process has no steps\. Add at least one step\./],
    ["measure without tolerance", "name: x\nops: [{ id: op10, title: a, kind: measure, features: [{ name: d, nominal: 1 }] }]", /Measurement 1 "d" needs a tolerance/],
    ["not yaml", "name: [x", /not valid YAML/],
  ];
  for (const [name, text, re] of bad) {
    it(`rejects: ${name}`, () => {
      expect(() => parseProcessYaml(text, "p")).toThrow(ProcessError);
      expect(() => parseProcessYaml(text, "p")).toThrow(re);
    });
  }

  it("gives each problem the step id and field, so the editor can put it next to the step", () => {
    const text =
      "name: x\nsetups: [{ id: s1, wcs: G54 }]\nops:\n  - { id: op10, title: Probe top, kind: probe, routine: probeZ, outputs: { top: op20.z } }\n  - { id: op20, title: Face, kind: cut, setup: s9, file: a.nc }";
    let err: unknown;
    try {
      parseProcessYaml(text, "p");
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ProcessError);
    const e = err as ProcessError;
    expect(e.details.map((d) => [d.opId, d.field])).toEqual([
      ["op10", "outputs.top"],
      ["op20", "setup"],
    ]);
    expect(e.issues[0]).toBe(issueLine(e.details[0]!));
    expect(e.issues[0]).toMatch(/^Step 1 \(op10\) "Probe top": The output "top" uses op20\.z, but op20 is step 2, which comes later\./);
    // schema issues carry the op id and field too
    let schemaErr: unknown;
    try {
      parseProcessYaml("name: x\nops: [{ id: op10, title: a, kind: cut, file: '' }]", "p");
    } catch (x) {
      schemaErr = x;
    }
    expect((schemaErr as ProcessError).details[0]).toMatchObject({ opId: "op10", field: "file", where: 'Step 1 (op10) "a"' });
    expect((schemaErr as ProcessError).issues[0]).toBe('Step 1 (op10) "a": The G-code file is empty. Pick a G-code file from the Part.');
  });
});

describe("step numbers", () => {
  const op = (id: string, setup: string | undefined, extra = "") => `  - { id: ${id}, title: ${id}, kind: manual, ${setup ? `setup: ${setup}, ` : ""}${extra}checklist: [a] }`;
  const labels = (yaml: string) => parseProcessYaml(yaml, "p").ops.map((o) => o.label);

  it("number by place: setup letter and count, or Step n in one setup", () => {
    const two = "name: x\nsetups: [{ id: a, wcs: G54 }, { id: b, wcs: G55 }]\nops:\n";
    expect(labels(`${two}${[op("op10", "a"), op("op20", "a"), op("op30", "b"), op("op5", "a"), op("op40", undefined)].join("\n")}`)).toEqual(["A1", "A2", "B1", "A3", "Bench 1"]);
    expect(labels(`name: x\nsetups: [{ id: a, wcs: G54 }]\nops:\n${[op("op50", "a"), op("op10", "a")].join("\n")}`)).toEqual(["Step 1", "Step 2"]);
  });

  it("the file's own label is kept in the file, and versions stored before still match", () => {
    const text = `name: x\nops:\n${op("a_40", undefined, 'label: "A 40", ')}\n${op("op20", undefined)}`;
    const p = parseProcessYaml(text, "p");
    expect(p.ops[0]).toMatchObject({ label: "Step 1", savedLabel: "A 40" });
    expect(processToYaml(p)).toMatch(/label: A 40/);
    expect(processToYaml(p)).not.toMatch(/Step 1/);
    // as an older version stored it: the label in the step, no savedLabel
    const store = new Store(":memory:");
    const v = new ProcessVersions(store.db);
    v.record(p, { commit: "a", files: {} });
    const json = (store.db.prepare("SELECT json FROM process_versions").get() as { json: string }).json;
    expect((JSON.parse(json) as { ops: { label: string }[] }).ops.map((o) => o.label)).toEqual(["A 40", "Op 20"]);
    expect(json).not.toMatch(/savedLabel/);
    expect(v.latest(p.id)!.ops[0]).toMatchObject({ label: "Step 1", savedLabel: "A 40" });
    expect(v.record(v.latest(p.id)!, { commit: "b", files: {} }).created).toBe(false);
  });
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
