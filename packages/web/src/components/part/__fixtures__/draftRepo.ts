import type { DraftOp, Op, ProcessDraft, Requirement, Setup, SourceRef } from "@mc/protocol";

/**
 * Fixture: a draft from a repo scan (mockup M3). A two-setup motor mount plate with four G-code
 * files and a README "Making one" section; both setups zero on G54, so there's a question.
 */

const readme = (line: number, text: string): SourceRef => ({ kind: "readme", path: "README.md", line, at: undefined, text });
const file = (path: string, text?: string): SourceRef => ({ kind: "file", path, line: undefined, at: undefined, text });
const header = (path: string, text?: string): SourceRef => ({ kind: "header", path, line: undefined, at: undefined, text });

const s1: Setup = { id: "setup1", name: "Setup 1 · Vise", fixtureId: "vise", wcs: "G54", stock: { kind: "box", min: { x: -140, y: -120, z: -48 }, max: { x: -60, y: -60, z: -40 } }, clearanceZ: undefined, model: undefined };
const s2: Setup = { id: "setup2", name: "Setup 2 · Flipped", fixtureId: "vise + 4 mm parallels", wcs: "G54", stock: undefined, clearanceZ: undefined, model: undefined };

const idle: Requirement[] = [{ kind: "idle" }, { kind: "homed" }];
const base = { passIf: [], notes: undefined, requires: [] as Requirement[] };

const ops: [Op, SourceRef[], boolean][] = [
  [{ ...base, id: "op10", label: "Op 10", title: "Clamp the blank", kind: "manual", setupId: "setup1", checklist: ["In the vise, 5 mm above the jaws"] }, [readme(12, "Clamp the blank in the vise, 5 mm above the jaws.")], false],
  [
    { ...base, id: "op20", label: "Op 20", title: "Probe corner and top", kind: "probe", setupId: "setup1", routine: "cornerXY", params: { cornerX: -140, cornerY: -120, topZ: -40, zeroWcs: "G54" }, plan: undefined, outputs: {}, requires: [...idle, { kind: "probe_registered", probe: "3d" }] },
    [file("probe-corner.nc", "3 × G38.2, then G10 L20 P0"), readme(13, "Probe the front-left corner and top (probe-corner.nc).")],
    false,
  ],
  [
    { ...base, id: "op30", label: "Op 30", title: "Profile and drill", kind: "cut", setupId: "setup1", file: "mount-op1-profile.nc", segment: undefined, expect: [], requires: [...idle, { kind: "tool", tool: 1 }] },
    [readme(14, "Run op1. Swap to the drill when it asks."), header("mount-op1-profile.nc", "T1 Ø6 flat, T3 Ø3 drill · G54 · 24 min")],
    false,
  ],
  [{ ...base, id: "op40", label: "Op 40", title: "Flip onto the parallels", kind: "manual", setupId: "setup2", checklist: ["Flip it onto the 4 mm parallels", "Tap it down"] }, [readme(15, "Flip it onto the 4 mm parallels, tap it down.")], false],
  [
    { ...base, id: "op50", label: "Op 50", title: "Probe the top", kind: "probe", setupId: "setup2", routine: "probeZ", params: { maxDepth: 20, zeroWcs: "G54" }, plan: undefined, outputs: {}, requires: [...idle, { kind: "probe_registered", probe: "3d" }] },
    [readme(16, "Touch off the top again, run op2-face.")],
    false,
  ],
  [{ ...base, id: "op60", label: "Op 60", title: "Face", kind: "cut", setupId: "setup2", file: "mount-op2-face.nc", segment: undefined, expect: [], requires: idle }, [readme(16, "Touch off the top again, run op2-face."), header("mount-op2-face.nc", "faces Z +0.5 to 0")], false],
  [
    { ...base, id: "op70", label: "Op 70", title: "Measure thickness", kind: "measure", setupId: "setup2", features: [{ name: "thickness", where: "thickness at the four corners, calipers", nominal: 6, tolMinus: 0.02, tolPlus: 0.02, unit: "mm" }] },
    [readme(17, "Should be 6.00. Lower Z by half of what's over, run op2-finish.")],
    false,
  ],
  [
    { ...base, id: "op80", label: "Op 80", title: "Lower Z by half the excess", kind: "adjust", setupId: "setup2", changes: [{ target: "G54.Z", expr: "-(op70.thickness - 6.00) / 2", label: "G54.Z" }], passIf: [] },
    [readme(17, "Should be 6.00. Lower Z by half of what's over, run op2-finish.")],
    false,
  ],
  [{ ...base, id: "op90", label: "Op 90", title: "Finish face", kind: "cut", setupId: "setup2", file: "mount-op2-finish.nc", segment: undefined, expect: [], requires: idle }, [readme(17, "run op2-finish."), header("mount-op2-finish.nc", "one pass at Z 0")], false],
  [{ ...base, id: "op100", label: "Op 100", title: "Deburr and bag", kind: "manual", setupId: undefined, checklist: ["Deburr the edges", "Bag it"] }, [readme(18, "Deburr, bag.")], false],
];

export const draftRepo: ProcessDraft = {
  id: "draft_repo_motor_mount",
  origin: { kind: "repo", partId: "motor-mount" },
  partId: "motor-mount",
  name: "Motor mount plate",
  setups: [s1, s2],
  ops: ops.map(([op, source, guess]): DraftOp => ({ op, source, guess })),
  questions: [
    {
      id: "q_wcs",
      text: "Both setups zero on G54.",
      detail: "Shall I keep each setup's zero and put it back when you switch setups? Then you don't re-check G54 by hand.",
      opIds: ["op40", "op50"],
      options: [
        { id: "restore", label: "Yes, restore per setup", detail: "The controller saves G54 when setup 1 ends and puts setup 2's back before step 5." },
        { id: "own", label: "Give setup 2 its own WCS (G55)", detail: "Setup 2's zero lives in G55; its files are changed to use G55." },
        { id: "leave", label: "Leave G54 alone", detail: "You re-zero G54 yourself after the flip, every piece." },
      ],
      recommended: "restore",
      answer: undefined,
    },
  ],
  found: {
    files: [
      { path: "mount-op1-profile.nc", kind: "gcode", tools: [1, 3], wcs: ["G54"], estimatedSec: 24 * 60, stock: "stock 80 × 60 × 8 (Makera header)", notes: ["T1 Ø6 flat, T3 Ø3 drill"] },
      { path: "mount-op2-face.nc", kind: "gcode", tools: [1], wcs: ["G54"], estimatedSec: 9 * 60, stock: undefined, notes: ["faces Z +0.5 to 0"] },
      { path: "mount-op2-finish.nc", kind: "gcode", tools: [1], wcs: ["G54"], estimatedSec: 4 * 60, stock: undefined, notes: ["one pass at Z 0"] },
      { path: "probe-corner.nc", kind: "probe-gcode", tools: [], wcs: ["G54"], estimatedSec: undefined, stock: undefined, notes: ["probing only: 3 × G38.2, then G10 L20 P0", "becomes a probe step"] },
      { path: "mount-plate.step", kind: "model", tools: [], wcs: [], estimatedSec: undefined, stock: undefined, notes: ["model · shown on the bed"] },
    ],
    readme: {
      path: "README.md",
      heading: "Making one",
      lines: [
        { n: 11, text: "## Making one", used: false },
        { n: 12, text: "Clamp the blank in the vise, 5 mm above the jaws.", used: true },
        { n: 13, text: "Probe the front-left corner and top (probe-corner.nc).", used: true },
        { n: 14, text: "Run op1. Swap to the drill when it asks.", used: true },
        { n: 15, text: "Flip it onto the 4 mm parallels, tap it down.", used: true },
        { n: 16, text: "Touch off the top again, run op2-face.", used: true },
        { n: 17, text: "Should be 6.00. Lower Z by half of what's over, run op2-finish.", used: true },
        { n: 18, text: "Deburr, bag.", used: true },
      ],
    },
  },
  timeline: undefined,
  selection: undefined,
  leftOut: [],
  createdAt: Date.UTC(2026, 11, 1, 10, 0),
};
