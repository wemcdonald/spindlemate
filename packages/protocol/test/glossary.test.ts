import { describe, expect, it } from "vitest";
import { codeInfo, glossaryPrompt, keyToLabel, offsetTargetName, unlabelledValues, valueLabel, workOriginName, type Op } from "../src/index.js";

describe("human names for codes", () => {
  it("names work origins, offsets and common codes", () => {
    expect(workOriginName("G54")).toBe("Work origin 1");
    expect(workOriginName("G59.3")).toBe("Work origin 9");
    expect(codeInfo("G55")?.name).toBe("Work origin 2");
    expect(offsetTargetName("G54.Z")).toBe("Work origin 1 Z");
    expect(offsetTargetName("g59 z")).toBe("Work origin 6 Z");
    expect(offsetTargetName("TLO")).toBe("Tool length");
    expect(offsetTargetName("TOOLMZ")).toBe("Tool on setter");
    expect(offsetTargetName("SOMETHING")).toBe("SOMETHING");
    expect(codeInfo("G38.2 Z-9 F150")?.name).toBe("Probe toward");
    expect(codeInfo("G10 L20 P1 Z0")?.name).toBe("Set work origin here");
    expect(codeInfo("M6 T9999")?.name).toBe("Change to the 3D probe");
    expect(codeInfo("M06 T3")?.name).toBe("Change to T3");
    expect(codeInfo("M490.2")?.name).toBe("Continue");
    expect(codeInfo("G01 X5")?.name).toBe("Cutting move");
    expect(codeInfo("$H")?.name).toBe("Home");
    expect(codeInfo("nonsense")).toBeUndefined();
  });

  it("the copilot prompt block lists them", () => {
    const g = glossaryPrompt();
    expect(g).toMatch(/G54 … G59, G59\.1 … G59\.3: Work origin 1 … 9/);
    expect(g).toMatch(/- TLO: Tool length\./);
  });

  it("values: labels first, a readable fallback from the key", () => {
    expect(keyToLabel("crown_x55_a0")).toBe("Crown x55 a0");
    const probe = { id: "op40", label: "Op 40", title: "Probe", kind: "probe", setupId: undefined, requires: [], passIf: [], notes: undefined, routine: "probeZ", params: undefined, plan: undefined, outputs: { axis_z: "top_z - 16", x0: "face_x" }, labels: { axis_z: "Rotary axis height" } } as Op;
    expect(valueLabel(probe, "axis_z")).toBe("Rotary axis height");
    expect(valueLabel(probe, "x0")).toBe("X0");
    expect(unlabelledValues(probe)).toEqual(["x0"]);
    const cut = { id: "op50", label: "Op 50", title: "Probe file", kind: "cut", setupId: undefined, requires: [], passIf: [], notes: undefined, file: "a.nc", segment: undefined, expect: [], stores: { crown_x55: { label: "Crown height at X55", from: "G59.Z" } } } as Op;
    expect(valueLabel(cut, "crown_x55")).toBe("Crown height at X55");
  });
});
