import { describe, expect, it } from "vitest";
import { parseLine } from "../src/index.js";

const xor = (s: string): number => [...s].reduce((a, c) => a ^ c.charCodeAt(0), 0);

describe("parseLine", () => {
  const gcodeCases: [string, string, number | undefined][] = [
    // input, expected words joined, N
    ["G0 X1 Y2", "G0 X1 Y2", undefined],
    ["g0x1y-2.5", "G0 X1 Y-2.5", undefined],
    ["G0X1Y2Z.5", "G0 X1 Y2 Z0.5", undefined],
    ["G1 X 1.5 F+300", "G1 X1.5 F300", undefined],
    ["N10 G0 X1 (comment) ; trailing", "G0 X1", 10],
    ["G0 (a) X1 (b) Y2", "G0 X1 Y2", undefined],
    ["  G1 X1. Y-.5  \r", "G1 X1 Y-0.5", undefined],
    ["M6T1", "M6 T1", undefined],
    ["M3 S12000", "M3 S12000", undefined],
    ["G38.2 Z-10 F100", "G38.2 Z-10 F100", undefined],
    ["G10 L20 P0 X0 Y0", "G10 L20 P0 X0 Y0", undefined],
    [`N5 G1 X1*${xor("N5 G1 X1")}`, "G1 X1", 5],
    ["X1e5", "X1 E5", undefined],
  ];
  it.each(gcodeCases)("gcode %s", (input, words, n) => {
    const p = parseLine(input);
    expect(p.kind).toBe("gcode");
    if (p.kind !== "gcode") return;
    expect(p.words.map((w) => `${w.letter}${w.value}`).join(" ")).toBe(words);
    expect(p.lineNumber).toBe(n);
  });

  it.each(["", "   ", "%", "% program start", "(only a comment)", "; semi", "N100", "N100 (x)"])("empty %j", (input) => {
    expect(parseLine(input).kind).toBe("empty");
  });

  const dollarCases: [string, string, string][] = [
    ["$H", "H", ""],
    ["$X", "X", ""],
    ["$J X1", "J", "X1"],
    ["$J=G91 X1 F500", "J", "G91 X1 F500"],
    ["$J=G91X1", "J", "G91X1"],
    ["$#", "#", ""],
    ["$$", "$", ""],
    ["$G", "G", ""],
    ["$RST=*", "RST", "*"],
  ];
  it.each(dollarCases)("dollar %s", (input, command, args) => {
    expect(parseLine(input)).toMatchObject({ kind: "dollar", command, args });
  });

  const shellCases: [string, string, string][] = [
    ["play /sd/gcodes/x.nc", "play", "/sd/gcodes/x.nc"],
    ["ls -e /sd/gcodes", "ls", "-e /sd/gcodes"],
    ["config-set sd foo 1", "config-set", "sd foo 1"],
    ["dfu", "dfu", ""],
    ["Version", "version", ""],
  ];
  it.each(shellCases)("shell %s", (input, command, args) => {
    expect(parseLine(input)).toMatchObject({ kind: "shell", command, args });
  });

  const errorCases: [string, RegExp][] = [
    ["G0 X1.2.3", /malformed number/],
    ["G0 X-", /malformed number/],
    ["G0 X--1", /malformed number/],
    ["G0 X", /malformed number/],
    ["G0 X1-2", /malformed number/],
    ["G0 X#1", /parameters/],
    ["G0 X[1+2]", /parameters/],
    ["G0 X1 (unclosed", /unclosed/],
    ["G0 X1 *abc", /checksum/],
    ["N5 G1 X1*1", /checksum mismatch/],
    ["N1 N2 G0", /duplicate N/],
    ["/G0 X1", /block delete/],
    ["G0 X1 @", /unexpected character/],
    ["?", /unexpected character/],
  ];
  it.each(errorCases)("error %s", (input, re) => {
    const p = parseLine(input);
    expect(p.kind).toBe("error");
    if (p.kind === "error") expect(p.message).toMatch(re);
  });
});
