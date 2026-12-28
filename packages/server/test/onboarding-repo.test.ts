import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifyPlan } from "@spindlemate/safety";
import { DEFAULT_SAFETY_CONFIG, type CutOp, type ProbeOp, type SafetySnapshot } from "@spindlemate/protocol";
import { applyAnswer, draftIssues, toProcess } from "../src/onboarding/draftModel.js";
import { rewriteWcs, selectedWcs, storedWcs } from "../src/onboarding/gcodeText.js";
import { probeLinesToPlan } from "../src/onboarding/probePlan.js";
import { draftFromScan, nameTitle } from "../src/onboarding/repoDraft.js";
import { parseHeader, pickSection, scanPart } from "../src/onboarding/scan.js";
import { parseProcessYaml, processToYaml } from "../src/projects/process.js";
import { FIXTURES } from "./fixtures/m4-session.js";

const BRACKET = join(FIXTURES, "repo-bracket");
const PLATE = join(FIXTURES, "repo-plate");

const snapshot = (over: Partial<SafetySnapshot> = {}): SafetySnapshot => ({
  mpos: { x: -100, y: -100, z: -50 },
  homed: true,
  activeWcs: "G54",
  wcsOffsets: { G54: { x: -120, y: -110, z: -60 } },
  toolOffsetZ: 0,
  state: "Idle",
  tool: 9999,
  probe: { registered: true, alive: true },
  ...over,
});

describe("scanPart", () => {
  const scan = scanPart(BRACKET);
  const file = (p: string) => scan.files.find((f) => f.path === p)!;

  it("finds G-code (tools, WCS, time, Makera stock), the probing-only file, the model and the README", () => {
    expect(scan.files.map((f) => [f.path, f.kind])).toEqual([
      ["bracket-op1-profile.nc", "gcode"],
      ["bracket-op2-face.nc", "gcode"],
      ["bracket-op2-finish.nc", "gcode"],
      ["bracket.step", "model"],
      ["probe-corner.nc", "probe-gcode"],
      ["README.md", "doc"],
    ]);
    const op1 = file("bracket-op1-profile.nc");
    expect(op1.tools).toEqual([1, 3]);
    expect(op1.wcs).toEqual(["G54"]);
    expect(op1.estimatedSec).toBeGreaterThan(0);
    expect(op1.stock).toBe("stock 80 × 60 × 8 (Makera header)");
    expect(op1.notes).toEqual(expect.arrayContaining(["T1 Ø6 flat", "T3 Ø3 drill", "toolpaths: Profile, Drill", "origin: top, front-left", "outside profile and two holes, side A."]));
    expect(file("probe-corner.nc").notes).toEqual(expect.arrayContaining(["probing only: 3 × G38.2 then G10 L20 P1", "becomes a probe step"]));
    expect(scan.details["probe-corner.nc"]!.stores).toEqual(["G54"]);
  });

  it('picks the README "Making one" section with its real line numbers (not "Files" or "Notes")', () => {
    expect(scan.readme?.heading).toBe("Making one");
    expect(scan.readme?.lines.map((l) => l.n)).toEqual([11, 12, 13, 14, 15, 16, 17, 18]);
    expect(scan.readme?.lines[1]).toEqual({ n: 12, text: "Clamp the blank in the vise, 5 mm above the jaws.", used: false });
  });

  it("reports Git LFS pointers as large files not fetched, and reads Fusion-style tool comments", () => {
    const plate = scanPart(PLATE);
    expect(plate.files.find((f) => f.path === "plate.stl")?.notes).toEqual(["large file stored in Git LFS, not fetched (12.3 MB)"]);
    expect(plate.details["plate.stl"]?.lfs).toBe(true);
    const op1 = plate.files.find((f) => f.path === "plate-op1.nc")!;
    expect(op1.tools).toEqual([1]);
    expect(op1.notes).toEqual(expect.arrayContaining(["T1 Ø6 flat", "Pocket and contour, side A"]));
    expect(plate.readme).toBeUndefined();
  });

  it("parses headers: Makera fields, Fusion tools, the leading description (not the file name)", () => {
    const h = parseHeader("(part-op1)\n(T2 D=3.175 CR=0. - ZMIN=-2. - ball end mill)\n(Roughs the pocket)\n;@MKR|STOCK|D=20|L=60\nG90\n(Later comment)\n", "part-op1.nc");
    expect(h.tools).toEqual([expect.objectContaining({ number: 2, diameter: 3.175, type: "ball" })]);
    expect(h.description?.value).toBe("Roughs the pocket");
    expect(h.stock?.value).toBe("Ø20 × 60");
  });

  it("picks sections: process headings, sibling Setup N sections, else the first numbered list", () => {
    expect(pickSection("R.md", "# X\n## Process in one screen\n1. a\n2. b\n## Files\n- f\n").heading).toBe("Process in one screen");
    const setups = pickSection("R.md", "# X\n## Setup 1\nclamp\n## Setup 2\nflip\n## Safety\nbe safe\n");
    expect(setups.lines.map((l) => l.text)).toEqual(["## Setup 1", "clamp", "## Setup 2", "flip"]);
    const list = pickSection("R.md", "# Widget\nIntro.\n\n1. Clamp it\n2. Run a.nc\n\nThanks\n");
    expect(list).toMatchObject({ how: "list", heading: "Widget", lines: [{ n: 4, text: "1. Clamp it" }, { n: 5, text: "2. Run a.nc" }] });
    expect(pickSection("R.md", "# Widget\nJust words.\n").how).toBe("none");
  });

  it("reads the real menorah-cup README section shape (Process in one screen)", () => {
    const s = pickSection("README.md", "# Menorah cup insert\n\nIntro\n\n## Process in one screen\n\n1. **Stock.** Cut blanks.\n2. **Setup 1.** Run `a.nc`.\n\n## Files\n\n- a.nc\n");
    expect(s.heading).toBe("Process in one screen");
    expect(s.lines.map((l) => l.n)).toEqual([5, 7, 8]);
  });
});

describe("draftFromScan: the bracket repo (M3)", () => {
  const x = draftFromScan(scanPart(BRACKET), "bracket", "Bracket");
  const d = x.draft;
  const ops = d.ops.map((o) => o.op);

  it("drafts 10 steps in two setups from the README, in README order", () => {
    expect(d.setups.map((s) => [s.id, s.name, s.wcs])).toEqual([
      ["setup1", "Setup 1 · Vise", "G54"],
      ["setup2", "Setup 2 · Flipped", "G54"],
    ]);
    expect(ops.map((o) => [o.id, o.setupId, o.kind, o.title])).toEqual([
      ["op10", "setup1", "manual", "Clamp the blank in the vise"],
      ["op20", "setup1", "probe", "Probe the front-left corner and top"],
      ["op30", "setup1", "cut", "Profile and drill"],
      ["op40", "setup2", "manual", "Flip it onto the 4 mm parallels"],
      ["op50", "setup2", "probe", "Touch off the top again"],
      ["op60", "setup2", "cut", "Face"],
      ["op70", "setup2", "measure", "Measure thickness"],
      ["op80", "setup2", "adjust", "Lower Z by half of what's over"],
      ["op90", "setup2", "cut", "Finish face"],
      ["op100", "setup2", "manual", "Deburr and bag"],
    ]);
    expect((ops[2] as CutOp).file).toBe("bracket-op1-profile.nc");
    expect(ops[2]!.notes).toBe("T1 Ø6 flat, then T3 Ø3 drill at a tool-change prompt. README: Swap to the drill when it asks.");
    expect(ops[2]!.requires).toEqual([{ kind: "idle" }, { kind: "homed" }, { kind: "op_passed", op: "op20" }]);
  });

  it("cites a README line, file or header for every step, and marks the README lines it used", () => {
    for (const o of d.ops) expect(o.source.length, o.op.id).toBeGreaterThan(0);
    expect(d.ops[1]!.source.map((s) => [s.kind, s.path, s.line])).toEqual([
      ["readme", "README.md", 13],
      ["file", "probe-corner.nc", undefined],
      ["header", "probe-corner.nc", 1],
    ]);
    expect(d.ops[2]!.source.map((s) => s.kind)).toEqual(["readme", "file", "header"]);
    expect(d.found?.readme?.lines.filter((l) => l.used).map((l) => l.n)).toEqual([12, 13, 14, 15, 16, 17, 18]);
  });

  it("turns the README measure/adjust lines into a measure op with a nominal and an adjust worked out from it", () => {
    expect(d.ops[6]).toMatchObject({ guess: true, op: { kind: "measure", features: [{ name: "thickness", nominal: 6, tolMinus: 0.05, tolPlus: 0.05 }] } });
    expect(ops[7]).toMatchObject({ kind: "adjust", changes: [{ target: "wcs.Z", expr: "-(op70.thickness - 6) / 2" }] });
    expect(d.ops[4]).toMatchObject({ guess: true, op: { kind: "probe", routine: "probeZ", params: { maxDepth: 80, zeroWcs: "G54" } } });
  });

  it("asks about the shared G54 slot, recommending restore (setup 2 already re-zeroes it)", () => {
    expect(d.questions).toHaveLength(1);
    expect(d.questions[0]).toMatchObject({ id: "q-wcs-g54", recommended: "restore", answer: undefined, detail: "Setup 2 already zeroes G54 before cutting." });
    expect(d.questions[0]!.options.map((o) => o.label)).toEqual(["Yes, restore per setup", "Give setup 2 its own WCS (G55)", "Leave G54 alone"]);
  });

  it("assembles into a Process that validates and round-trips through process.yaml", () => {
    expect(draftIssues(d)).toEqual([]);
    const proc = toProcess(d, "bracket");
    const again = parseProcessYaml(processToYaml(proc), "bracket");
    expect(again.ops.map((o) => o.id)).toEqual(ops.map((o) => o.id));
    expect(again.setups.map((s) => s.wcs)).toEqual(["G54", "G54"]);
  });

  it("converts the probe file into a plan that classifies sensibly: probe steps ask, nothing is blocked", () => {
    const plan = (ops[1] as ProbeOp).plan!;
    expect(plan.steps[0]!.gcode).toEqual(["M498"]);
    const probes = plan.steps.filter((s) => s.capture?.kind === "probe");
    expect(probes.map((s) => s.capture)).toEqual([
      { kind: "probe", name: "probe_z", axis: "z" },
      { kind: "probe", name: "probe_x", axis: "x" },
      { kind: "probe", name: "probe_y", axis: "y" },
    ]);
    // G10 L20 P1 becomes "select G54" + "G10 L20 P0" (the Z1 adds to a WCS that isn't active).
    expect(plan.steps.flatMap((s) => s.gcode).filter((g) => /G10/.test(g))).toEqual(["G10 L20 P0 Z0", "G10 L20 P0 X1", "G10 L20 P0 Y1"]);
    const c = classifyPlan(snapshot(), plan.steps, DEFAULT_SAFETY_CONFIG);
    expect(c.verdict).toBe("confirm");
    plan.steps.forEach((s, i) => {
      if (s.capture?.kind === "probe") expect(c.steps[i]!.verdict).toBe("confirm");
      expect(c.steps[i]!.verdict).not.toBe("blocked");
    });
    expect(c.steps[0]!.verdict).toBe("auto");
    // Without the probe registered, the probe steps are blocked.
    const unreg = classifyPlan(snapshot({ tool: 1, probe: { registered: false, alive: undefined } }), plan.steps, DEFAULT_SAFETY_CONFIG);
    expect(unreg.verdict).toBe("blocked");
    expect(unreg.steps.find((s) => s.categories.includes("probe_not_ready"))).toBeDefined();
  });

  it("blocks a converted probe move that would leave machine travel", () => {
    const r = probeLinesToPlan(["G90 G53 G0 X-250", "G91", "G38.2 Z-10 F100"], { title: "t", summary: "s", start: "G54" })!;
    const c = classifyPlan(snapshot(), r.plan.steps, DEFAULT_SAFETY_CONFIG);
    expect(c.verdict).toBe("blocked");
    expect(c.steps[1]!.categories).toContain("out_of_travel");
  });

  it("keeps a G10 L2 from a probe file as written, and the classifier blocks it", () => {
    const r = probeLinesToPlan(["G91", "G38.2 Z-10 F100", "G10 L2 P1 Z-40"], { title: "t", summary: "s", start: "G54" })!;
    expect(r.plan.steps[2]).toMatchObject({ description: "Offset write as the file has it (G10 L2 P1 Z-40)", gcode: ["G10 L2 P1 Z-40"] });
    expect(classifyPlan(snapshot(), r.plan.steps, DEFAULT_SAFETY_CONFIG).steps[2]!.categories).toContain("unsafe_offset");
  });
});

describe("draftFromScan: no README (plate)", () => {
  const scan = scanPart(PLATE);

  it("orders files by name, splits setups on op1/op2, puts the probe file first, guesses load steps", () => {
    const x = draftFromScan(scan, "plate", "Plate");
    const d = x.draft;
    expect(d.setups.map((s) => [s.name, s.wcs])).toEqual([
      ["Setup 1", "G54"],
      ["Setup 2", "G54"],
    ]);
    expect(d.ops.map((o) => [o.op.setupId, o.op.kind, o.op.title, o.guess])).toEqual([
      ["setup1", "manual", "Load and clamp the stock", true],
      ["setup1", "probe", "Touch off the top and zero G54 Z", false],
      ["setup1", "cut", "Pocket and contour", false],
      ["setup2", "manual", "Flip or re-clamp the part for setup 2", true],
      ["setup2", "cut", "Face side B", false],
    ]);
    expect(d.found?.readme).toBeUndefined();
  });

  it("shared G54 with no re-zero: leave fails validation in plain words, restore adds a guessed Z touch, own_wcs moves setup 2 to G55", () => {
    const x = draftFromScan(scan, "plate", "Plate");
    const q = x.draft.questions[0]!;
    expect(q.detail).toBe("Setup 2 doesn't zero G54 before 'Face side B', so I'd add a Z touch there.");
    applyAnswer(x, q.id, "leave");
    expect(draftIssues(x.draft)).toEqual(["setups: Setup 2 shares G54 with Setup 1 but never zeroes it before 'Face side B'. Add a probe step, or give Setup 2 its own WCS."]);

    applyAnswer(x, q.id, "restore");
    expect(draftIssues(x.draft)).toEqual([]);
    const added = x.draft.ops.find((o) => o.op.title === "Zero G54 on the new side")!;
    expect(added).toMatchObject({ guess: true, op: { kind: "probe", setupId: "setup2", routine: "probeZ", params: { zeroWcs: "G54" } } });
    expect(x.draft.ops.map((o) => o.op.id)).toEqual(["op10", "op20", "op30", "op40", "op45", "op50"]);

    applyAnswer(x, q.id, "own_wcs");
    expect(x.draft.ops.some((o) => o.op.title === "Zero G54 on the new side")).toBe(false);
    expect(x.draft.setups.map((s) => s.wcs)).toEqual(["G54", "G55"]);
    const cut = x.draft.ops.find((o) => o.op.setupId === "setup2" && o.op.kind === "cut")!.op as CutOp;
    expect(cut.file).toBe("plate-op2.g55.nc");
    expect(x.ctx.files["plate-op2.g55.nc"]).toEqual({ kind: "repo", path: "plate-op2.nc", rewrite: { from: "G54", to: "G55" } });
    expect(draftIssues(x.draft)).toEqual([]);

    // Changing the answer back undoes the move and the copy.
    applyAnswer(x, q.id, "leave");
    expect(x.draft.setups.map((s) => s.wcs)).toEqual(["G54", "G54"]);
    expect((x.draft.ops.find((o) => o.op.setupId === "setup2" && o.op.kind === "cut")!.op as CutOp).file).toBe("plate-op2.nc");
    expect(x.ctx.files).toEqual({});
  });

  it("own_wcs on the bracket also points setup 2's Z touch at G55", () => {
    const x = draftFromScan(scanPart(BRACKET), "bracket", "Bracket");
    applyAnswer(x, "q-wcs-g54", "own_wcs");
    expect(x.draft.ops.find((o) => o.op.id === "op50")!.op).toMatchObject({ params: { zeroWcs: "G55" } });
    expect(x.draft.ops.filter((o) => o.op.kind === "cut" && o.op.setupId === "setup2").map((o) => (o.op as CutOp).file)).toEqual(["bracket-op2-face.g55.nc", "bracket-op2-finish.g55.nc"]);
  });
});

describe("draftFromScan: README wording edge cases", () => {
  it("cue words inside file names are not cues (setup2 in a name), toolpath names are deduped", () => {
    const dir = mkdtempSync(join(tmpdir(), "mc-readme-"));
    try {
      const g = (tp: string) => `;@MKR|TOOLPATH|[T1]${tp}|T1\n;@MKR|TOOLPATH|[T2]${tp}|T2\nG90 G54\nS10000 M3\nG0 X0 Y0 Z5\nG1 Z-1 F100\nM5\nM30\n`;
      writeFileSync(join(dir, "part-setup1-rough.nc"), g("Rough"));
      writeFileSync(join(dir, "part-setup2-finish.nc"), g("Finish"));
      writeFileSync(join(dir, "README.md"), "# Part\n\n## Steps\n1. Clamp it in the vise.\n2. Run part-setup1-rough.nc.\n3. Run part-setup2-finish.nc. It should be 10.00.\n");
      const d = draftFromScan(scanPart(dir), "part", "Part").draft;
      expect(d.setups).toHaveLength(1);
      expect(d.ops.map((o) => [o.op.kind, o.op.title])).toEqual([
        ["manual", "Clamp it in the vise"],
        ["cut", "Rough"],
        ["cut", "Finish"],
        ["measure", "Measure size"],
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("G-code text helpers", () => {
  it("rewrites a WCS in code only, including G10 Pn, never in comments", () => {
    const src = "G90 G54 (keep G54 here)\nG10 L20 P1 Z0 ; G54 zero\nG54.1 P2\nG0 X1";
    expect(rewriteWcs(src, "G54", "G55")).toBe("G90 G55 (keep G54 here)\nG10 L20 P2 Z0 ; G54 zero\nG54.1 P2\nG0 X1");
    expect(selectedWcs("G90 G55\n(G56)\nG57 X0")).toEqual(["G55", "G57"]);
    expect(storedWcs("G55\nG10 L20 P0 Z0\nG10 L20 P3 X0")).toEqual(["G55", "G56"]);
  });

  it("titles files from their names", () => {
    const all = ["bracket-op1-face-profile.nc", "bracket-op2-flip-face.nc"];
    expect(nameTitle(all[0]!, all)).toBe("Face and profile");
    expect(nameTitle(all[1]!, all)).toBe("Face");
  });
});
