import { describe, expect, it } from "vitest";
import { DEFAULT_SAFETY_CONFIG } from "@spindlemate/protocol";
import { CLEARLY_OUT_MM, overrunText, travelCheck, travelChip, wcsTranslation, type TravelInput } from "../src/components/job/travel.ts";

// Z1 envelope (machine coords): X/Y −206..−1, Z −102..−1
const travel = DEFAULT_SAFETY_CONFIG.travel;
const pocket = { min: { x: 0, y: 0, z: -1 }, max: { x: 40, y: 30, z: 5 } };

function input(p: Partial<TravelInput>): TravelInput {
  return { bounds: pocket, fileWcs: ["G54"], activeWcs: "G54", wcsOffsets: {}, tlo: undefined, live: undefined, travel, ...p };
}

describe("travel check", () => {
  it("inside: work bounds + G54 offset stay in the envelope", () => {
    const c = travelCheck(input({ wcsOffsets: { G54: { x: -150, y: -130, z: -60 } } }));
    expect(c).toEqual({ kind: "inside", wcs: "G54" });
  });

  it("machine Z = work Z + WCS Z + TLO", () => {
    // pocket top Z5 + G54 Z −10 = −5: inside; a TLO of +5 puts it at 0, past the −1 top of travel
    const off = { G54: { x: -150, y: -130, z: -10 } };
    expect(travelCheck(input({ wcsOffsets: off, tlo: 0 })).kind).toBe("inside");
    const c = travelCheck(input({ wcsOffsets: off, tlo: 5 }));
    expect(c.kind).toBe("outside");
    if (c.kind !== "outside") return;
    expect(c.over).toEqual([{ axis: "z", side: "max", by: 1 }]);
    expect(c.clearly).toBe(false); // exactly 1 mm: at the limit, not clearly out
  });

  it("clearly outside when past a limit by more than CLEARLY_OUT_MM", () => {
    const c = travelCheck(input({ wcsOffsets: { G54: { x: -32, y: -130, z: -60 } } }));
    expect(c.kind).toBe("outside");
    if (c.kind !== "outside") return;
    expect(c.over).toEqual([{ axis: "x", side: "max", by: 9 }]);
    expect(c.clearly).toBe(true);
    expect(CLEARLY_OUT_MM).toBe(1);
    expect(overrunText(c.over)).toBe("X+ by 9.0 mm");
  });

  it("flags the low side too", () => {
    const c = travelCheck(input({ wcsOffsets: { G54: { x: -220, y: -130, z: -60 } } }));
    expect(c.kind === "outside" && c.over[0]).toEqual({ axis: "x", side: "min", by: 14 });
  });

  it("prefers the live mpos − wpos for the active WCS (it already includes the TLO)", () => {
    const c = travelCheck(input({ wcsOffsets: { G54: { x: 0, y: 0, z: 0 } }, live: { x: -150, y: -130, z: -60 }, tlo: 50 }));
    expect(c.kind).toBe("inside");
  });

  it("uses the file's WCS offsets when it selects a WCS that isn't active", () => {
    const i = input({ fileWcs: ["G55"], activeWcs: "G54", live: { x: -150, y: -130, z: -60 }, wcsOffsets: { G55: { x: -10, y: -130, z: -60 } } });
    const c = travelCheck(i);
    expect(c.kind === "outside" && c.wcs).toBe("G55");
    expect(wcsTranslation("G55", i)).toEqual({ x: -10, y: -130, z: -60 });
  });

  it("a file without a WCS word runs in the active one", () => {
    const c = travelCheck(input({ fileWcs: [], activeWcs: "G56", wcsOffsets: { G56: { x: -150, y: -130, z: -60 } } }));
    expect(c).toEqual({ kind: "inside", wcs: "G56" });
  });

  it("unknown when the offsets haven't been read, or the file mixes WCS", () => {
    expect(travelCheck(input({}))).toEqual({ kind: "unknown", why: "G54 offsets not read yet" });
    expect(travelCheck(input({ fileWcs: ["G54", "G55"], live: { x: 0, y: 0, z: 0 } }))).toEqual({ kind: "unknown", why: "the file uses G54 and G55" });
  });

  it("nothing to check without bounds", () => {
    expect(travelCheck(input({ bounds: undefined }))).toEqual({ kind: "none" });
  });

  it("chips: information, with a warn chip for outside", () => {
    expect(travelChip({ kind: "none" })).toBeUndefined();
    expect(travelChip({ kind: "inside", wcs: "G54" })).toMatchObject({ text: "✓ inside travel", tone: "ok" });
    expect(travelChip({ kind: "unknown", why: "x" })).toMatchObject({ text: "travel: unknown", tone: "plain" });
    expect(travelChip({ kind: "outside", wcs: "G54", over: [{ axis: "x", side: "max", by: 0.4 }], clearly: false })).toMatchObject({ tone: "warn" });
    expect(travelChip({ kind: "outside", wcs: "G54", over: [{ axis: "x", side: "max", by: 12 }], clearly: true })).toMatchObject({ text: "outside travel", tone: "bad" });
  });
});
