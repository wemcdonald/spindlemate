import type { DraftOp, Op, ProcessDraft, Requirement, SessionItem, Setup, SourceRef } from "@mc/protocol";

/**
 * Fixture: a draft from today's session (mockup M4). A bracket made by hand: probe, two files,
 * a flip after a gap, and a hand-typed G10 L20 Z-0.15 the drafter can't explain on its own.
 * Times are local wall-clock times so the cites read 09:58, 10:05, … in any time zone.
 */

const at = (h: number, m: number) => new Date(2026, 11, 1, h, m).getTime();
const seen = (h: number, m: number, text: string): SourceRef => ({ kind: "session", path: undefined, line: undefined, at: at(h, m), text });

const s1: Setup = { id: "setup1", name: "Setup 1", fixtureId: undefined, wcs: "G54", stock: undefined, clearanceZ: undefined, model: undefined };
const s2: Setup = { id: "setup2", name: "Setup 2", fixtureId: undefined, wcs: "G55", stock: undefined, clearanceZ: undefined, model: undefined };

const idle: Requirement[] = [{ kind: "idle" }, { kind: "homed" }];
const base = { passIf: [], notes: undefined, requires: [] as Requirement[] };

const ops: [Op, SourceRef[], boolean][] = [
  [{ ...base, id: "op10", label: "Op 10", title: "Load and clamp the stock", kind: "manual", setupId: "setup1", checklist: ["Load and clamp the stock", "Check the probe before the first touch"] }, [seen(9, 58, "Homed")], false],
  [
    { ...base, id: "op20", label: "Op 20", title: "Corner probe, front-left + top", kind: "probe", setupId: "setup1", routine: "cornerXY", params: { cornerX: -160.4, cornerY: -110.62, topZ: -12.75, zeroWcs: "G54" }, plan: undefined, outputs: {}, requires: [...idle, { kind: "probe_registered", probe: "3d" }] },
    [seen(10, 5, "G54 X −160.40 Y −110.62 Z −12.75")],
    false,
  ],
  [{ ...base, id: "op30", label: "Op 30", title: "Face and profile", kind: "cut", setupId: "setup1", file: "bracket-op1-face-profile.nc", segment: undefined, expect: [], requires: idle }, [seen(10, 12, "Played bracket-op1-face-profile.nc")], false],
  [{ ...base, id: "op40", label: "Op 40", title: "Flip the part", kind: "manual", setupId: "setup2", checklist: ["Flip the part and clamp it"] }, [seen(10, 40, "6 min, no commands; Z parked")], true],
  [
    { ...base, id: "op50", label: "Op 50", title: "Z probe, top", kind: "probe", setupId: "setup2", routine: "probeZ", params: { maxDepth: 20, zeroWcs: "G55" }, plan: undefined, outputs: {}, requires: [...idle, { kind: "probe_registered", probe: "3d" }] },
    [seen(10, 46, "Z probe, top: Z −12.75 → −16.80")],
    false,
  ],
  [{ ...base, id: "op60", label: "Op 60", title: "Face", kind: "cut", setupId: "setup2", file: "bracket-op2-flip-face.nc", segment: undefined, expect: [], requires: idle }, [seen(10, 48, "Played bracket-op2-flip-face.nc")], false],
  [
    { ...base, id: "op70", label: "Op 70", title: "Lower Z by 0.15", kind: "adjust", setupId: "setup2", changes: [{ target: "G55.Z", expr: "-0.15", label: "G55.Z" }] },
    [seen(10, 58, "MDI G10 L20 P0 Z-0.15 (typed by hand)")],
    true,
  ],
  [{ ...base, id: "op80", label: "Op 80", title: "Face again at the lowered Z", kind: "cut", setupId: "setup2", file: "bracket-op2-flip-face.nc", segment: undefined, expect: [], requires: idle }, [seen(11, 0, "Played bracket-op2-flip-face.nc again")], false],
];

const tl = (id: number, h: number, m: number, kind: SessionItem["kind"], text: string, detail?: string, minor = false, flagged = false): SessionItem => ({ id: `e${id}`, at: at(h, m), kind, text, detail, minor, flagged });

export const draftSession: ProcessDraft = {
  id: "draft_session_bracket",
  origin: { kind: "session", from: at(9, 58), to: at(11, 3) },
  partId: undefined,
  name: "Bracket",
  setups: [s1, s2],
  ops: ops.map(([op, source, guess]): DraftOp => ({ op, source, guess })),
  questions: [
    {
      id: "q_offset",
      text: "At 10:58 you lowered Z by 0.15 mm by hand. Where did 0.15 come from?",
      detail: undefined,
      opIds: ["op70"],
      options: [
        { id: "measured", label: "I measured the part", detail: 'Adds "Measure ___, expect ___" (you type the reading each time), then works out the Z change from it.' },
        { id: "fixed", label: "It's the same every time", detail: "A fixed −0.15 mm adjustment, applied after asking." },
        { id: "once", label: "Only this once", detail: "Leave it out of the steps." },
      ],
      recommended: "measured",
      answer: undefined,
    },
  ],
  found: undefined,
  timeline: [
    tl(1, 9, 58, "home", "Homed"),
    tl(2, 10, 1, "jog", "12 jog moves", undefined, true),
    tl(3, 10, 5, "probe", "Corner probe, front-left + top", "G54 X −160.40 Y −110.62 Z −12.75 · probe registered"),
    tl(4, 10, 12, "file", "Played bracket-op1-face-profile.nc", "24 min · T1, swapped to T3 at 10:27"),
    tl(5, 10, 37, "mdi", "MDI G53 G0 Z-3 · park", undefined, true),
    tl(6, 10, 40, "gap", "6 min, no commands"),
    tl(7, 10, 46, "probe", "Z probe, top", "G54 Z −12.75 → −16.80"),
    tl(8, 10, 48, "file", "Played bracket-op2-flip-face.nc", "9 min"),
    tl(9, 10, 57, "read", "MDI $# · read only", undefined, true),
    tl(10, 10, 58, "offset", "MDI G10 L20 P0 Z-0.15", "G54 Z −16.80 → −16.95 · lowered by hand", false, true),
    tl(11, 11, 0, "file", "Played bracket-op2-flip-face.nc again", "3 min · at the lowered Z"),
    tl(12, 11, 5, "file", "Played bracket-op1-face-profile.nc", "piece 2?"),
  ],
  selection: { from: at(9, 58), to: at(11, 3) },
  leftOut: ["12 jog moves", "a $# read"],
  createdAt: at(11, 6),
};
