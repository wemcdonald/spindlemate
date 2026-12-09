import { describe, expect, it } from "vitest";
import { flipSign } from "../src/util.ts";

describe("flipSign", () => {
  it("flips both ways and handles blank and +", () => {
    expect(flipSign("55")).toBe("-55");
    expect(flipSign("-12.5")).toBe("12.5");
    expect(flipSign("+3")).toBe("-3");
    expect(flipSign("")).toBe("-");
    expect(flipSign("-")).toBe("");
    expect(flipSign(" 0.5 ")).toBe("-0.5");
  });
});
