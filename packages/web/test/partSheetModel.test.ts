import { describe, expect, it } from "vitest";
import type { PartSummary, ProcessDraft, ScannedFile } from "@spindlemate/protocol";
import { draftRepo } from "../src/components/part/__fixtures__/draftRepo.ts";
import { draftSession } from "../src/components/part/__fixtures__/draftSession.ts";
import { clock } from "../src/components/part/draftModel.ts";
import {
  clickRow,
  cutFiles,
  defaultAnchor,
  draftStarter,
  fileFacts,
  foundGroups,
  inSpan,
  leftOutRows,
  leftOutText,
  notFetched,
  rangeRows,
  sameSpan,
  savesText,
  shortUrl,
  sourceLine,
  unsureHead,
  type Span,
} from "../src/components/part/sheetModel.ts";

// The fixtures are the server drafters' real output (M3 bracket repo, M4 session).
const tl = draftSession.timeline!;
const sel = draftSession.selection!;
const picked = (s: Span | undefined) => tl.filter((it) => inSpan(it, s)).map((it) => it.id);

describe("the session span", () => {
  it("the drafter's span: home to just before piece 2", () => {
    expect(picked(sel)).toEqual(["s0", "s1", "s2", "s3", "s4", "s5", "s6", "s7", "s8", "s9", "s10"]);
    expect(clock(sel.from)).toBe("09:58");
    expect(clock(sel.to)).toBe("11:03");
  });

  it("a click outside the span moves the nearest end out to the row", () => {
    expect(picked(clickRow(tl, sel, 11))).toEqual(picked({ from: sel.from, to: tl[11]!.at }));
    expect(picked(clickRow(tl, sel, 11))).toContain("s11");
    const late: Span = { from: tl[6]!.at, to: tl[9]!.at };
    expect(picked(clickRow(tl, late, 2))).toEqual(["s2", "s3", "s4", "s5", "s6", "s7", "s8", "s9"]);
  });

  it("a click inside moves the nearer end just past the row, so it drops out", () => {
    // near the start: the start moves after it
    expect(picked(clickRow(tl, sel, 0))).toEqual(["s1", "s2", "s3", "s4", "s5", "s6", "s7", "s8", "s9", "s10"]);
    expect(picked(clickRow(tl, sel, 2))).toEqual(["s3", "s4", "s5", "s6", "s7", "s8", "s9", "s10"]);
    // near the end: the end moves before it
    expect(picked(clickRow(tl, sel, 9))).toEqual(["s0", "s1", "s2", "s3", "s4", "s5", "s6", "s7", "s8"]);
  });

  it("rows at the same time move together; the only ticked row stays ticked", () => {
    expect(tl[4]!.at).toBe(tl[5]!.at); // the park MDI and the gap after it
    const fromPark: Span = { from: tl[4]!.at, to: sel.to };
    expect(picked(clickRow(tl, fromPark, 4))).toEqual(["s6", "s7", "s8", "s9", "s10"]);
    const one: Span = { from: tl[3]!.at, to: tl[3]!.at };
    expect(clickRow(tl, one, 3)).toBe(one);
    expect(clickRow(tl, undefined, 7)).toEqual({ from: tl[7]!.at, to: tl[7]!.at });
  });

  it("shift-click sets a range from the anchor, either way round", () => {
    expect(picked(rangeRows(tl, 2, 7))).toEqual(["s2", "s3", "s4", "s5", "s6", "s7"]);
    expect(rangeRows(tl, 7, 2)).toEqual(rangeRows(tl, 2, 7));
    expect(rangeRows(tl, 2, 99)).toBeUndefined();
    // no row clicked yet: the range starts at the span's nearer end
    expect(defaultAnchor(tl, sel, 2)).toBe(0);
    expect(defaultAnchor(tl, sel, 11)).toBe(10);
    expect(defaultAnchor(tl, undefined, 5)).toBe(5);
    expect(sameSpan(sel, { ...sel })).toBe(true);
    expect(sameSpan(sel, undefined)).toBe(false);
  });

  it("lists the left-out rows inside the span", () => {
    expect(leftOutRows(draftSession).map((it) => it.text)).toEqual(["12 jog moves", "MDI $#"]);
    expect(leftOutText(draftSession)).toBe("Left out: 12 jog moves and a $# read (they don't change the part).");
    expect(leftOutText(draftRepo)).toBeUndefined();
    expect(leftOutText({ ...draftSession, leftOut: ["the Z change at 10:58 (only that once)"] })).toBe("Left out: the Z change at 10:58 (only that once).");
  });
});

describe("header and footer copy", () => {
  it("source line: the repo URL, branch and file count; the session's day and span", () => {
    const parts: PartSummary[] = [{ id: "bracket", slug: "bracket", name: "Bracket", origin: { kind: "git", url: "https://github.com/you/bracket.git", branch: "main" }, head: undefined, behind: 0, ahead: 0, updatedAt: 0 } as unknown as PartSummary];
    expect(sourceLine(draftRepo, parts)).toBe("github.com/you/bracket · main · 6 files");
    expect(sourceLine(draftRepo, [])).toBe("bracket · 6 files");
    expect(sourceLine(draftSession, [], sel.from + 3600_000)).toBe("today, 09:58–11:03");
    expect(sourceLine(draftSession, [], sel.from + 26 * 3600_000)).toBe("yesterday, 09:58–11:03");
  });

  it("short URLs", () => {
    expect(shortUrl("git@github.com:you/motor-mount.git")).toBe("github.com/you/motor-mount");
    expect(shortUrl("https://user@github.com/you/x.git")).toBe("github.com/you/x");
    expect(shortUrl("file:///tmp/z1/repo-bracket")).toBe("/tmp/z1/repo-bracket");
    expect(shortUrl("/srv/parts/bracket/")).toBe("/srv/parts/bracket");
    expect(shortUrl("file:///var/folders/xb/T/z1-repo/repo-bracket")).toBe("…/z1-repo/repo-bracket");
    expect(shortUrl("https://git.local:8443/x")).toBe("git.local:8443/x");
  });

  it("what saving writes", () => {
    expect(savesText(draftRepo, { hasBrief: false })).toBe("Saving writes `process.yaml` and `PART.md` to the `controller` branch. Nothing runs until you start a run; every step can be edited later.");
    expect(savesText(draftRepo, { hasBrief: true })).toMatch(/^Saving writes `process.yaml` to the `controller` branch\./);
    expect(cutFiles(draftSession)).toEqual(["gcode/bracket-op1-face-profile.nc", "gcode/bracket-op2-flip-face.nc"]);
    expect(savesText(draftSession)).toBe("Saving makes a new Part with copies of these 2 files, its steps in `process.yaml`. Nothing runs until you start a run.");
  });

  it("what the scan found, as the left column shows it", () => {
    const g = foundGroups(draftRepo);
    expect(g.programs.map((f) => f.path)).toEqual(["bracket-op1-profile.nc", "bracket-op2-face.nc", "bracket-op2-finish.nc", "probe-corner.nc"]);
    expect(g.models.map((f) => f.path)).toEqual(["bracket.step"]);
    expect(g.other).toEqual([]); // the README is shown as its own section
    expect(fileFacts(g.programs[0]!)).toBe("T1 Ø6 flat, T3 Ø3 drill · G54 · 2 min · stock 80 × 60 × 8 (Makera header) · outside profile and two holes, side A.");
    expect(fileFacts(g.programs[3]!)).toMatch(/^probing only: 3 × G38.2 then G10 L20 P1 · becomes a probe step/);
    const lfs: ScannedFile = { path: "big.nc", kind: "gcode", tools: [], wcs: [], estimatedSec: undefined, stock: undefined, notes: ["large file stored in Git LFS, not fetched (48.0 MB)"] };
    expect(notFetched(lfs)).toBe(true);
    expect(notFetched(g.programs[0]!)).toBe(false);
    expect(fileFacts(lfs)).toBe("large file stored in Git LFS, not fetched (48.0 MB)");
  });
});

describe("the copilot's starter note", () => {
  it("session: the span, the guesses and the open questions", () => {
    const s = draftStarter(draftSession);
    expect(s.lead).toBe("I selected 09:58 to 11:03, everything up to where bracket-op1-face-profile.nc starts again, which looks like piece 2. It becomes 8 steps in 2 setups. Tick or untick rows on the left if the span is wrong.");
    expect(s.unsure).toHaveLength(4);
    expect(s.unsure[0]).toMatch(/^Step 4, "Flip the part", is my guess from 10:37/);
    expect(s.unsure[2]).toBe("At 10:58 you lowered Z by 0.15 mm by hand. Where did 0.15 come from?");
    expect(unsureHead(s.unsure.length)).toBe("4 things I wasn't sure of:");
  });

  it("repo: what it read; answered questions drop out", () => {
    const s = draftStarter(draftRepo);
    expect(s.lead).toBe('I drafted 10 steps in 2 setups from README.md\'s "Making one" section and the 4 G-code files. Each step shows where it came from.');
    expect(s.unsure.filter((u) => u.startsWith("Step "))).toHaveLength(2);
    const answered: ProcessDraft = { ...draftRepo, questions: draftRepo.questions.map((q) => ({ ...q, answer: q.recommended })) };
    expect(draftStarter(answered).unsure).toHaveLength(2);
    expect(unsureHead(2)).toBe("Two things I wasn't sure of:");
  });
});
