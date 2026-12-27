import { describe, expect, it } from "vitest";
import { fitWithin, pastedImages } from "../src/components/copilot/photos.ts";

const paste = (types: string[], text = "") => ({ files: types.map((type) => ({ type }) as File) as unknown as FileList, getData: () => text });

describe("copilot photos", () => {
  it("fits the longest side and never enlarges", () => {
    expect(fitWithin(4032, 3024, 1568)).toEqual({ width: 1568, height: 1176 });
    expect(fitWithin(3024, 4032, 1568)).toEqual({ width: 1176, height: 1568 });
    expect(fitWithin(800, 600, 1568)).toEqual({ width: 800, height: 600 });
    expect(fitWithin(10000, 1, 1568)).toEqual({ width: 1568, height: 1 });
  });

  it("takes pasted images, but text when the clipboard has both", () => {
    expect(pastedImages(paste(["image/png", "application/pdf"]))).toHaveLength(1);
    expect(pastedImages(paste(["image/png"], "A1\tB1"))).toHaveLength(0);
    expect(pastedImages(paste([], "hello"))).toHaveLength(0);
  });
});
