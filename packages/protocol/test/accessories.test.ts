import { describe, expect, it } from "vitest";
import { accessoryCommand, accessoryState, parseDiagnose, parseStatus } from "../src/index.js";

describe("accessoryState", () => {
  it("reads the modes from status S: and suction / probe laser from diagnose (fw 1.0.12 capture)", () => {
    const st = parseStatus("<Idle|MPos:0,0,0|WPos:0,0,0|S:0.0,12000.0,100.0,0,40.3,29.0,1,1,0,0>");
    const d = parseDiagnose("{S:0,12000,0,0,40,28|L:0,0|V:1,42|F:0,0|G:1,0,0,1,80|T:1|C:1|E:0,0,0,0,0,1,0,0|P:0,0|I:0|RSSI:-73}");
    expect(accessoryState(st, d)).toEqual({ suction: true, autoVacuum: false, autoBlow: true, autoBedClean: true, probeLaser: true });
  });
  it("unknown without reports", () => {
    expect(accessoryState(undefined, undefined)).toEqual({ suction: undefined, autoVacuum: undefined, autoBlow: undefined, autoBedClean: undefined, probeLaser: undefined });
  });
  it("commands", () => {
    expect(accessoryCommand("autoBlow", true, 140)).toBe("M331.1 S100");
    expect(accessoryCommand("autoBlow", true)).toBe("M331.1");
    expect(accessoryCommand("probeLaser", false)).toBe("M494.2");
    expect(accessoryCommand("suction", true)).toBe("M851");
  });
});
