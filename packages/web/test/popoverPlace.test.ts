import { describe, expect, it } from "vitest";
import { placeVertically } from "../src/components/shell/Popover.tsx";

const view = { top: 50, bottom: 800 };

describe("where a menu opens", () => {
  it("under its button when it fits", () => {
    expect(placeVertically({ top: 100, bottom: 130 }, 300, view)).toEqual({ top: 138, above: false, maxHeight: undefined });
  });
  it("over a button near the bottom, right against it", () => {
    expect(placeVertically({ top: 700, bottom: 730 }, 300, view)).toEqual({ top: 392, above: true, maxHeight: undefined });
  });
  it("on the roomier side and scrolling when it fits neither way, inside the usable screen", () => {
    const p = placeVertically({ top: 500, bottom: 530 }, 900, view);
    expect(p.above).toBe(true);
    expect(p.top).toBeGreaterThanOrEqual(view.top);
    expect(p.top + p.maxHeight!).toBeLessThanOrEqual(500);
  });
});
