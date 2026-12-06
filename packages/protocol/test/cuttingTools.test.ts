import { describe, expect, it } from "vitest";
import { cutterTypeOf, gcodeToolLabel, matchingTools, missingTools, parseGcodeTools, toolStock, type CuttingTool } from "../src/cuttingTools.js";

const tool = (o: Partial<CuttingTool>): CuttingTool => ({
  id: o.id ?? "t",
  source: "custom",
  catalogId: undefined,
  makeraId: undefined,
  name: "tool",
  type: "flat",
  diameter: 6,
  shank: undefined,
  fluteLength: undefined,
  cornerRadius: undefined,
  angle: undefined,
  materials: [],
  count: 1,
  notes: undefined,
  createdAt: 0,
  updatedAt: 0,
  ...o,
});

describe("parseGcodeTools", () => {
  it("reads Makera Studio's @MKR TOOL lines, with the SKU", () => {
    const text = [
      ";@MKR|BEGIN",
      ";@MKR|TOOL|number=1|id=112131605017|name=6*17mm Flat End(Metal)|type=Flat End|handlediameter=6|sticklength=0|shoulderlength=17|flutelength=17|diameter=6|tipdiameter=6|cornerradius=0|angle=0|halfAngle=0",
      ";@MKR|TOOL|number=2|id=|name=D5 R2.5 Ball 6sh 30reach (Metal)|type=Ball Nose|handlediameter=6|diameter=5|tipdiameter=5|cornerradius=2.5",
      ";@MKR|TOOLPATH|number=1|tool_number=1|name=[T1]Rotary Carving",
      "G90",
    ].join("\n");
    expect(parseGcodeTools(text)).toEqual([
      { number: 1, diameter: 6, type: "flat", name: "6*17mm Flat End(Metal)", makeraId: "112131605017", cornerRadius: 0 },
      { number: 2, diameter: 5, type: "ball", name: "D5 R2.5 Ball 6sh 30reach (Metal)", makeraId: undefined, cornerRadius: 2.5 },
    ]);
  });

  it("reads Fusion and hand-written tool comments; the first line per tool wins", () => {
    const text = ["(T1 D=6. CR=0. - ZMIN=-8. - flat end mill)", "; T2 D5 CR2.5 5mm ball 2FL, 6mm shank Z1 T2", "; T2-D5 R2.5 Ball 6sh 30reach (Metal)", "; T1 6mm flat 3FL alu Z1 T1 D6", "T1 M6"].join("\n");
    const t = parseGcodeTools(text);
    expect(t.map((x) => [x.number, x.diameter, x.type, x.cornerRadius])).toEqual([
      [1, 6, "flat", 0],
      [2, 5, "ball", 2.5],
    ]);
    expect(parseGcodeTools("; T2-D5 R2.5 Ball 6sh")[0]).toMatchObject({ number: 2, diameter: 5, type: "ball", cornerRadius: 2.5 });
  });

  it("finds nothing in a file without tool lines", () => {
    expect(parseGcodeTools("( placeholder )\nT1 M6\nG0 X0")).toEqual([]);
  });

  it("names cutter types from words", () => {
    expect(cutterTypeOf("Ball Nose")).toBe("ball");
    expect(cutterTypeOf("90º Chamfer")).toBe("chamfer");
    expect(cutterTypeOf("30º Engraving(Metal)")).toBe("engraver");
    expect(cutterTypeOf("3.175*1.5*8.5mm Corn")).toBe("corn");
    expect(cutterTypeOf("6mm flat 3FL")).toBe("flat");
    expect(cutterTypeOf("mystery")).toBeUndefined();
  });
});

describe("matching a file's tools to the inventory", () => {
  const inv = [
    tool({ id: "a", makeraId: "112131605017", name: "6*17mm Flat End(Metal)", diameter: 6, count: 2 }),
    tool({ id: "b", name: "6mm flat 3FL alu", diameter: 6.02, count: 1 }),
    tool({ id: "c", name: "D5 ball", type: "ball", diameter: 5, count: 0 }),
  ];

  it("matches a Makera SKU exactly, before sizes", () => {
    expect(matchingTools({ number: 1, diameter: 6, type: "flat", name: undefined, makeraId: "112131605017", cornerRadius: undefined }, inv).map((t) => t.id)).toEqual(["a"]);
  });

  it("otherwise matches type and diameter within 0.05 mm; no type matches any type", () => {
    expect(matchingTools({ number: 1, diameter: 6, type: "flat", name: undefined, makeraId: "999", cornerRadius: undefined }, inv).map((t) => t.id)).toEqual(["a", "b"]);
    expect(matchingTools({ number: 1, diameter: 6, type: "ball", name: undefined, makeraId: undefined, cornerRadius: undefined }, inv)).toEqual([]);
    expect(matchingTools({ number: 1, diameter: 5, type: undefined, name: undefined, makeraId: undefined, cornerRadius: undefined }, inv).map((t) => t.id)).toEqual(["c"]);
    expect(matchingTools({ number: 1, diameter: 6.1, type: "flat", name: undefined, makeraId: undefined, cornerRadius: undefined }, inv)).toEqual([]);
  });

  it("counts what Will has, and lists the tools he has none of", () => {
    const tools = parseGcodeTools("; T1 D6 flat\n; T2 D5 ball\n; T3 D2 drill");
    const stock = toolStock(tools, inv);
    expect(stock.map((s) => s.have)).toEqual([3, 0, 0]);
    expect(missingTools(stock).map((s) => gcodeToolLabel(s.tool))).toEqual(["T2 Ø5 ball nose", "T3 Ø2 drill"]);
  });
});
