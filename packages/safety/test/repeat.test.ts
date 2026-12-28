import { describe, expect, it } from "vitest";
import type { RiskCategory, StepVerdict } from "@spindlemate/protocol";
import { matchRepeat } from "../src/repeat.js";

const v = (verdict: StepVerdict["verdict"], ...categories: RiskCategory[]): StepVerdict => ({ verdict, categories, reasons: [], predictedEnd: undefined });
const prev = (gcode: string[], verdict: StepVerdict) => ({ gcode, verdict, status: "done" });
const next = (gcode: string[], verdict: StepVerdict) => ({ description: "d", gcode, verdict });

describe("clean repeats", () => {
  it("small X/Y/Z changes, A anything and slower feeds still match; the original's confirms are trusted", () => {
    const r = matchRepeat(
      [prev(["G0 X-150 Y-96 A30"], v("auto", "xy_at_clearance")), prev(["G38.2 Z-10 F60"], v("confirm", "probe"))],
      [next(["G0 X-149.5 Y-96 A120"], v("auto", "xy_at_clearance")), next(["G38.2 Z-9.8 F40"], v("confirm", "probe"))],
    );
    expect(r).toEqual({ ok: true, trusted: [false, true], changes: ["X +0.50", "Z +0.20", "F40"] });
  });

  it("never trusts the spindle, cuts or offset writes, or a confirm the original didn't have", () => {
    expect(matchRepeat([prev(["M3 S12000"], v("confirm", "spindle"))], [next(["M3 S12000"], v("confirm", "spindle"))])).toEqual({ ok: true, trusted: [false], changes: [] });
    expect(matchRepeat([prev(["G0 Z-5"], v("confirm", "z_down"))], [next(["G0 Z-5"], v("confirm", "z_down", "uncertain_position"))])).toMatchObject({ trusted: [false] });
  });

  it("refuses bigger moves, faster feeds, other words and changed shapes", () => {
    expect(matchRepeat([prev(["G0 X1"], v("auto"))], [next(["G0 X4"], v("auto"))])).toMatchObject({ ok: false, reason: /moves X 3.00 mm/ });
    expect(matchRepeat([prev(["G0 Z-5"], v("auto"))], [next(["G0 Z-6"], v("auto"))])).toMatchObject({ ok: false, reason: /changes Z by 1.00/ });
    expect(matchRepeat([prev(["G1 X1 F60"], v("auto"))], [next(["G1 X1 F600"], v("auto"))])).toMatchObject({ ok: false, reason: /faster/ });
    expect(matchRepeat([prev(["G0 X1"], v("auto"))], [next(["G1 X1"], v("auto"))])).toMatchObject({ ok: false, reason: /changed G0 to G1/ });
    expect(matchRepeat([prev(["G0 X1"], v("auto"))], [next(["G0 X1 Z2"], v("auto"))])).toMatchObject({ ok: false, reason: /changed shape/ });
    expect(matchRepeat([prev(["play /sd/a.nc"], v("confirm", "job_start"))], [next(["play /sd/b.nc"], v("confirm", "job_start"))])).toMatchObject({ ok: false });
    expect(matchRepeat([{ ...prev(["G0 X1"], v("auto")), status: "failed" }], [next(["G0 X1"], v("auto"))])).toMatchObject({ ok: false, reason: /didn't finish/ });
  });
});
