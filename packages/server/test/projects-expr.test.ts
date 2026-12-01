import { describe, expect, it } from "vitest";
import { evaluate, ExprError, fillTemplate, parseExpr, refsOf, scopeOf, templateExprs } from "../src/projects/expr.js";

const scope = scopeOf(
  { h0: 0.12, h90: -0.05, h180: -0.1, h270: 0.07, a: 2, b: 3, stem_d: 20.66, zero: 0 },
  { op20: { stem_d: 20.66 }, op30: { runout: 0.04, angle: 270 }, probe: { axis_z: -40.123 } },
);

describe("expr: evaluation table", () => {
  const cases: [string, number][] = [
    ["1", 1],
    ["1 + 2 * 3", 7],
    ["(1 + 2) * 3", 9],
    ["10 / 4", 2.5],
    ["-3 + 5", 2],
    ["--3", 3],
    ["-(2 + 3)", -5],
    ["2 ^ 3", 8],
    ["2 ^ 3 ^ 2", 512],
    ["-2 ^ 2", -4],
    ["1e-3 * 1000", 1],
    [".5 + .25", 0.75],
    ["a * b", 6],
    ["op30.runout", 0.04],
    ["probe.axis_z + 1", -39.123],
    ["sqrt(16)", 4],
    ["abs(-0.07)", 0.07],
    ["min(3, 1, 2)", 1],
    ["max(3, 1, 2)", 3],
    ["avg(1, 2, 3, 6)", 3],
    ["deg(atan2(1, 1))", 45],
    ["rad(180)", Math.PI],
    ["hypot(3, 4)", 5],
    ["round(1.23456, 2)", 1.23],
    ["pi", Math.PI],
    ["op30.runout <= 0.05", 1],
    ["op30.runout > 0.05", 0],
    ["abs(stem_d - 20.60) <= 0.03 && a == 2", 0],
    ["abs(stem_d - 20.60) <= 0.03 || a == 2", 1],
    ["!zero", 1],
    ["a != b", 1],
    // -Δ/2 finish allowance from the rough measurement
    ["-(op20.stem_d - 20.60) / 2", -0.03],
  ];
  for (const [src, want] of cases) {
    it(src, () => expect(evaluate(src, scope)).toBeCloseTo(want, 9));
  }

  it("the brief's runout formula e = ½√((h0−h180)² + (h90−h270)²)", () => {
    const e = evaluate("0.5 * sqrt((h0 - h180)^2 + (h90 - h270)^2)", scope);
    expect(e).toBeCloseTo(0.5 * Math.sqrt(0.22 ** 2 + 0.12 ** 2), 12);
    // and its angle (direction of the high side)
    const ang = evaluate("deg(atan2(h90 - h270, h0 - h180))", scope);
    expect(ang).toBeCloseTo((Math.atan2(-0.12, 0.22) * 180) / Math.PI, 9);
  });
});

describe("expr: errors", () => {
  const bad: [string, RegExp][] = [
    ["1 +", /end of expression/],
    ["(1 + 2", /Expected "\)"/],
    ["foo(1)", /Unknown function "foo"/],
    ["sqrt(1, 2)", /takes 1 argument/],
    ["1 $ 2", /Unexpected character "\$"/],
    ["a < b < 3", /Chained comparisons/],
    ["op30.", /value name/],
    ["process.exit(1)", /Unexpected "\("/],
    ["constructor", /Unknown value constructor/],
    ["toString(1)", /Unknown function "toString"/],
    ["a / zero", /Division by zero/],
    ["missing + 1", /Unknown value missing/],
    ["op99.x", /Unknown value op99.x/],
    ["sqrt(-1)", /not a finite number/],
  ];
  for (const [src, re] of bad) {
    it(src, () => {
      expect(() => evaluate(src, scope)).toThrow(ExprError);
      expect(() => evaluate(src, scope)).toThrow(re);
    });
  }
  it("rejects very long input", () => expect(() => parseExpr("1+".repeat(2000) + "1")).toThrow(/too long/));
});

describe("expr: helpers", () => {
  it("lists refs", () => {
    expect(refsOf("op20.stem_d - nominal + abs(op30.runout)")).toEqual([
      { op: "op20", name: "stem_d" },
      { op: undefined, name: "nominal" },
      { op: "op30", name: "runout" },
    ]);
  });
  it("fills instruction templates", () => {
    const s = scopeOf({ angle: 92.345, amount: 0.2234 }, {});
    expect(fillTemplate("Tap the {angle}° side by about {amount} mm", s)).toBe("Tap the 92.3° side by about 0.223 mm");
    expect(fillTemplate("G0 A{angle}", s)).toBe("G0 A92.3");
    expect(fillTemplate("half: {amount / 2}", s)).toBe("half: 0.112");
    expect(templateExprs("{a} and {b + 1}")).toEqual(["a", "b + 1"]);
  });
});
