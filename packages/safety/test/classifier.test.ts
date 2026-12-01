import { describe, expect, it } from "vitest";
import { DEFAULT_SAFETY_CONFIG, type RiskCategory, type SafetyConfig, type SafetySnapshot, type StepInput, type Vec3, type Verdict } from "@mc/protocol";
import { classifyPlan, classifyStep, defaultConfirmPrompt, resolveConfig } from "../src/index.js";

const G54 = { x: -200, y: -150, z: -80 };
const OFFSETS = { G54, G55: { x: -100, y: -100, z: -50 }, G56: { x: 0, y: 0, z: 0 }, G57: { x: 0, y: 0, z: 0 }, G58: { x: 0, y: 0, z: 0 }, G59: { x: 0, y: 0, z: 0 } };

function snap(over: Partial<SafetySnapshot> = {}): SafetySnapshot {
  // Default: the 3D probe is the registered active tool and its last signal check passed.
  return { mpos: { x: -1, y: -1, z: -1 }, homed: true, activeWcs: "G54", wcsOffsets: OFFSETS, toolOffsetZ: 0, state: "Idle", tool: 9999, probe: { registered: true, alive: true }, ...over };
}
const step = (gcode: string[], description = "test step"): StepInput => ({ description, gcode });
/** Explicit travel envelope so these tests do not depend on DEFAULT_SAFETY_CONFIG.travel. */
const TRAVEL = { min: { x: -400, y: -300, z: -150 }, max: { x: 0, y: 0, z: 0 } };
const CFG: SafetyConfig = resolveConfig({ travel: TRAVEL });
const cfg = (over: Partial<SafetyConfig> = {}): SafetyConfig => resolveConfig({ travel: TRAVEL, ...over });

interface Case {
  name: string;
  lines: string[];
  snap?: Partial<SafetySnapshot>;
  cfg?: Partial<SafetyConfig>;
  verdict: Verdict;
  /** Categories that must be present. */
  cats?: RiskCategory[];
  /** Categories that must be absent. */
  not?: RiskCategory[];
  reason?: RegExp;
  end?: Partial<Vec3> | null;
}

const LOW = { mpos: { x: -150, y: -100, z: -60 } }; // below clearance

const cases: Case[] = [
  // ---- reads
  { name: "status ?", lines: ["?"], verdict: "auto", cats: ["read"] },
  { name: "$#", lines: ["$#"], verdict: "auto", cats: ["read"] },
  { name: "$G", lines: ["$G"], verdict: "auto", cats: ["read"] },
  { name: "$I", lines: ["$I"], verdict: "auto", cats: ["read"] },
  { name: "comment only", lines: ["(just a comment)"], verdict: "auto" },
  { name: "semicolon comment", lines: ["; hello"], verdict: "auto" },
  { name: "blank", lines: ["", "   "], verdict: "auto" },
  { name: "version", lines: ["version"], verdict: "auto", cats: ["read"] },
  { name: "diagnose", lines: ["diagnose"], verdict: "auto", cats: ["read"] },
  { name: "ls dir", lines: ["ls /sd/gcodes"], verdict: "auto", cats: ["read"] },
  { name: "config-get", lines: ["config-get sd zprobe.slow_feedrate"], verdict: "auto", cats: ["read"] },
  { name: "reads keep predicted end", lines: ["?", "$#"], verdict: "auto", end: { x: -1, y: -1, z: -1 } },
  { name: "empty step", lines: [], verdict: "auto", end: { x: -1, y: -1, z: -1 } },
  { name: "G90/G21 modal only", lines: ["G90 G21"], verdict: "auto" },
  { name: "WCS select only", lines: ["G55"], verdict: "auto" },
  { name: "dwell", lines: ["G4 P1"], verdict: "auto" },
  { name: "coolant on/off", lines: ["M7", "M9"], verdict: "auto" },
  { name: "T without M6", lines: ["T2"], verdict: "auto", not: ["tool_change"] },

  // ---- Z probe flow (single steps from a known position)
  { name: "G53 G0 Z-1 retract from low", lines: ["G53 G0 Z-1"], snap: LOW, verdict: "auto", cats: ["z_up"], end: { x: -150, y: -100, z: -1 } },
  { name: "G53 G0 Z-1 at clearance is no-op", lines: ["G53 G0 Z-1"], verdict: "auto", end: { z: -1 } },
  { name: "XY at clearance", lines: ["G53 G0 X-100 Y-80"], verdict: "auto", cats: ["xy_at_clearance"], end: { x: -100, y: -80, z: -1 } },
  { name: "XY within clearance tolerance", lines: ["G53 G0 X-100 Y-80"], snap: { mpos: { x: -1, y: -1, z: -1.04 } }, verdict: "auto", cats: ["xy_at_clearance"] },
  { name: "XY just outside tolerance", lines: ["G53 G0 X-100 Y-80"], snap: { mpos: { x: -1, y: -1, z: -1.06 } }, verdict: "confirm", cats: ["xy_below_clearance"] },
  { name: "G91 Z-20 descends", lines: ["G91 G0 Z-20"], verdict: "confirm", cats: ["z_down"], reason: /down 20 mm.*Z -1\.0 → -21\.0 machine/, end: { z: -21 } },
  { name: "G38.2 probe", lines: ["G91 G38.2 Z-30 F100"], snap: { mpos: { x: -100, y: -80, z: -21 } }, verdict: "confirm", cats: ["probe"], reason: /Probe down up to 30 mm at 100 mm\/min/, end: null },
  { name: "G38.3 probe X", lines: ["G91 G38.3 X-10 F50"], snap: { mpos: { x: -100, y: -80, z: -21 } }, verdict: "confirm", cats: ["probe"], reason: /Probe toward -X up to 10 mm at 50 mm\/min/ },
  { name: "probe target out of travel", lines: ["G53 G38.2 Z-200 F100"], verdict: "blocked", cats: ["probe", "out_of_travel"] },
  { name: "G91 Z2 after known probe contact", lines: ["G91 G0 Z2"], snap: { mpos: { x: -100, y: -80, z: -45.3 } }, verdict: "auto", cats: ["z_up"], end: { z: -43.3 } },
  { name: "probe then retract in same step", lines: ["G38.2 Z-30 F100", "G91 G0 Z2"], snap: { mpos: { x: -100, y: -80, z: -21 } }, verdict: "confirm", cats: ["probe", "uncertain_position"], end: null },
  { name: "probe then G53 Z-1 same step", lines: ["G91 G38.2 Z-30 F100", "G53 G0 Z-1"], snap: { mpos: { x: -100, y: -80, z: -21 } }, verdict: "confirm", cats: ["probe", "z_up"], not: ["uncertain_position"], end: { x: -100, y: -80, z: -1 } },

  // ---- Z moves
  { name: "absolute work Z up", lines: ["G0 Z75"], snap: LOW, verdict: "auto", cats: ["z_up"], end: { z: -5 } },
  { name: "absolute work Z down", lines: ["G0 Z5"], verdict: "confirm", cats: ["z_down"], reason: /down 74 mm/ },
  { name: "G1 Z down", lines: ["G1 Z-5 F300"], verdict: "confirm", cats: ["z_down"] },
  { name: "Z down tiny", lines: ["G91 G0 Z-0.01"], verdict: "confirm", cats: ["z_down"] },
  { name: "Z above travel blocked", lines: ["G53 G0 Z5"], verdict: "blocked", cats: ["out_of_travel"], reason: /Z 5\.0/ },
  { name: "Z below travel blocked", lines: ["G53 G1 Z-151 F100"], verdict: "blocked", cats: ["out_of_travel", "z_down"] },
  { name: "relative Z up past top blocked", lines: ["G91 G0 Z3"], verdict: "blocked", cats: ["out_of_travel"] },

  // ---- XY moves
  { name: "XY below clearance", lines: ["G0 X10 Y10"], snap: LOW, verdict: "confirm", cats: ["xy_below_clearance"], reason: /below the clearance/ },
  { name: "G1 XY below clearance", lines: ["G1 X10 F500"], snap: LOW, verdict: "confirm", cats: ["xy_below_clearance"] },
  { name: "XY at clearance work coords", lines: ["G0 X50 Y50"], verdict: "auto", cats: ["xy_at_clearance"], end: { x: -150, y: -100, z: -1 } },
  { name: "XY at clearance G55", lines: ["G55 G0 X-10 Y-10"], verdict: "auto", cats: ["xy_at_clearance"], end: { x: -110, y: -110 } },
  { name: "diagonal plunge", lines: ["G0 X50 Y50 Z5"], verdict: "confirm", cats: ["z_down", "xy_below_clearance"], reason: /while moving/ },
  { name: "diagonal rise from low", lines: ["G53 G0 X-100 Z-1"], snap: LOW, verdict: "confirm", cats: ["xy_below_clearance"], not: ["z_down"] },
  { name: "diagonal down staying above clearance", lines: ["G53 G0 X-100 Z-1"], snap: { mpos: { x: -1, y: -1, z: -0.5 } }, verdict: "confirm", cats: ["z_down", "xy_at_clearance"] },
  { name: "XY endpoint out of travel X", lines: ["G53 G0 X-450"], verdict: "blocked", cats: ["out_of_travel"], reason: /X -450\.0/ },
  { name: "XY endpoint out of travel Y+", lines: ["G53 G0 Y10"], verdict: "blocked", cats: ["out_of_travel"] },
  { name: "work move out of travel", lines: ["G0 X250"], verdict: "blocked", cats: ["out_of_travel"] },
  { name: "edge of travel allowed", lines: ["G53 G0 X-400 Y-300"], verdict: "auto", cats: ["xy_at_clearance"] },

  // ---- arcs
  { name: "arc in travel at clearance", lines: ["G53 G0 X-100 Y-100", "G91 G2 X20 Y0 I10 J0 F500"], verdict: "auto", cats: ["xy_at_clearance"] },
  { name: "arc leaves travel mid-path", lines: ["G53 G0 X-5 Y-100", "G91 G3 X0 Y20 I0 J10 F500"], verdict: "blocked", cats: ["out_of_travel"], reason: /mid-path/ },
  { name: "arc below clearance", lines: ["G91 G3 X-30 Y0 I-15 J0 F500"], snap: LOW, verdict: "confirm", cats: ["xy_below_clearance"] },
  { name: "helix down", lines: ["G91 G2 X0 Y0 Z-2 I5 J0 F300"], snap: LOW, verdict: "confirm", cats: ["z_down", "xy_below_clearance"] },
  { name: "bad arc radius", lines: ["G2 X10 Y0 R1 F100"], snap: LOW, verdict: "confirm", cats: ["unknown"] },

  // ---- jogs
  { name: "$J relative Z down", lines: ["$J=G91 Z-5 F500"], verdict: "confirm", cats: ["z_down"], reason: /down 5 mm/ },
  { name: "$J default relative X at clearance", lines: ["$J X-10 F1000"], verdict: "auto", cats: ["xy_at_clearance"], end: { x: -11 } },
  { name: "$J G53 Z up", lines: ["$J=G53 Z-1 F1000"], snap: LOW, verdict: "auto", cats: ["z_up"] },
  { name: "$J XY below clearance", lines: ["$J=G91 X5 F500"], snap: LOW, verdict: "confirm", cats: ["xy_below_clearance"] },
  { name: "$J out of travel", lines: ["$J=G91 X10 F500"], verdict: "blocked", cats: ["out_of_travel"] },
  { name: "$J malformed", lines: ["$J=G91 Q5"], verdict: "confirm", cats: ["unknown"] },
  { name: "$J inch", lines: ["$J=G20 G91 Z-1 F10"], verdict: "confirm", cats: ["z_down"], reason: /25\.4 mm/ },

  // ---- units
  { name: "G20 inch Z down", lines: ["G20 G91 G0 Z-1"], verdict: "confirm", cats: ["z_down"], reason: /down 25\.4 mm/, end: { z: -26.4 } },
  { name: "G20 inch XY at clearance", lines: ["G20 G91 G0 X-2"], verdict: "auto", cats: ["xy_at_clearance"], end: { x: -51.8 } },
  { name: "G20 inch out of travel", lines: ["G20 G53 G0 X-20"], verdict: "blocked", cats: ["out_of_travel"] },

  // ---- unhomed
  { name: "unhomed motion blocked", lines: ["G53 G0 Z-1"], snap: { homed: false }, verdict: "blocked", cats: ["unhomed_motion"] },
  { name: "unhomed jog blocked", lines: ["$J=G91 X1 F100"], snap: { homed: false }, verdict: "blocked", cats: ["unhomed_motion"] },
  { name: "unhomed probe blocked", lines: ["G38.2 Z-5 F100"], snap: { homed: false }, verdict: "blocked", cats: ["unhomed_motion"] },
  { name: "unhomed $H confirm", lines: ["$H"], snap: { homed: false }, verdict: "confirm", cats: ["homing"], not: ["unhomed_motion"], end: { x: -1, y: -1, z: -1 } },
  { name: "unhomed G28.2 confirm", lines: ["G28.2"], snap: { homed: false }, verdict: "confirm", cats: ["homing"], not: ["unhomed_motion"] },
  { name: "unhomed $H then move", lines: ["$H", "G53 G0 X-50 Y-50"], snap: { homed: false }, verdict: "confirm", cats: ["homing", "xy_at_clearance"], not: ["unhomed_motion"] },
  { name: "unhomed reads ok", lines: ["?", "$#"], snap: { homed: false }, verdict: "auto" },
  { name: "unhomed spindle not motion", lines: ["M3 S1000"], snap: { homed: false }, verdict: "confirm", cats: ["spindle"], not: ["unhomed_motion"] },
  { name: "homed $H", lines: ["$H"], snap: LOW, verdict: "confirm", cats: ["homing"], end: { x: -1, y: -1, z: -1 } },
  { name: "$H unknown position", lines: ["$H"], snap: { mpos: undefined }, verdict: "confirm", cats: ["homing"], end: { x: -1, y: -1, z: -1 } },
  { name: "$X unlock", lines: ["$X"], verdict: "confirm", cats: ["raw"] },

  // ---- denylist
  { name: "config-set blocked", lines: ["config-set sd x 1"], verdict: "blocked", cats: ["denylisted"] },
  { name: "denylist case-insensitive", lines: ["CONFIG-SET sd x 1"], verdict: "blocked", cats: ["denylisted"] },
  { name: "dfu blocked", lines: ["dfu"], verdict: "blocked", cats: ["denylisted"] },
  { name: "rm blocked", lines: ["rm /sd/gcodes/a.nc"], verdict: "blocked", cats: ["denylisted"] },
  { name: "M500 blocked", lines: ["M500"], verdict: "blocked", cats: ["denylisted"] },
  { name: "m500 lowercase blocked", lines: ["m500"], verdict: "blocked", cats: ["denylisted"] },
  { name: "M500 within line blocked", lines: ["G90 M500"], verdict: "blocked", cats: ["denylisted"] },
  { name: "M502 in garbage blocked", lines: ["M502 #1"], verdict: "blocked", cats: ["denylisted"] },
  { name: "M5 not confused with M500", lines: ["M5"], verdict: "auto", not: ["denylisted"] },
  { name: "custom denylist G code", lines: ["G28"], cfg: { denylist: ["G28"] }, verdict: "blocked", cats: ["denylisted"] },
  { name: "denylist emptied", lines: ["config-set sd x 1"], cfg: { denylist: [] }, verdict: "confirm", cats: ["raw"], not: ["denylisted"] },
  { name: "denylist hit in multi-line", lines: ["?", "G53 G0 Z-1", "config-default"], verdict: "blocked", cats: ["read", "denylisted"] },

  // ---- job / raw
  { name: "play job", lines: ["play /sd/gcodes/a.nc"], verdict: "confirm", cats: ["job_start"], reason: /a\.nc/, end: null },
  { name: "raw console", lines: ["abort"], verdict: "confirm", cats: ["raw"] },
  { name: "raw console unknown", lines: ["set_temp 3"], verdict: "confirm", cats: ["raw"] },
  { name: "after play, XY uncertain", lines: ["play /sd/a.nc", "G53 G0 X-10"], verdict: "confirm", cats: ["job_start", "uncertain_position"] },

  // ---- spindle / laser
  { name: "M3 S10000", lines: ["M3 S10000"], verdict: "confirm", cats: ["spindle"], reason: /Turn spindle on at 10000 rpm/ },
  { name: "M4", lines: ["M4 S8000"], verdict: "confirm", cats: ["spindle"], reason: /counter-clockwise/ },
  { name: "M5 auto", lines: ["M5"], verdict: "auto" },
  { name: "S change while on", lines: ["M3 S5000", "S9000"], verdict: "confirm", cats: ["spindle"] },
  { name: "laser M321", lines: ["M321"], verdict: "confirm", cats: ["laser"], not: ["unknown"] },

  // ---- offsets
  { name: "G10 L20 P1 Z0", lines: ["G10 L20 P1 Z0"], verdict: "confirm", cats: ["offset_write"], reason: /G54/ },
  { name: "G10 L2 blocked", lines: ["G10 L2 P2 X0 Y0"], verdict: "blocked", cats: ["unsafe_offset"], reason: /G10 L20 P0 X-1 Y-1.*select G55 first/ },
  { name: "G92", lines: ["G92 X0 Y0"], verdict: "confirm", cats: ["offset_write"] },
  { name: "G92.1", lines: ["G92.1"], verdict: "confirm", cats: ["offset_write"] },
  { name: "G10 bad L", lines: ["G10 L9 P1 Z0"], verdict: "confirm", cats: ["offset_write", "unknown"] },
  { name: "G28.1 store", lines: ["G28.1"], verdict: "confirm", cats: ["offset_write"] },

  // ---- tool change
  { name: "M6 T2", lines: ["T2 M6"], verdict: "confirm", cats: ["tool_change"], reason: /T2/, end: null },
  { name: "after M6, Z move uncertain", lines: ["T2 M6", "G91 G0 Z-1"], verdict: "confirm", cats: ["tool_change", "uncertain_position"] },
  { name: "after M6, G53 Z retract auto part", lines: ["T1 M6", "G53 G0 Z-1"], verdict: "confirm", cats: ["tool_change", "z_up"], not: ["uncertain_position"] },

  // ---- unknown / errors
  { name: "unknown M code", lines: ["M777"], verdict: "confirm", cats: ["unknown"] },
  { name: "unknown G code", lines: ["G43 H1"], verdict: "confirm", cats: ["unknown"] },
  { name: "unknown then move is uncertain", lines: ["M777", "G53 G0 X-50"], verdict: "confirm", cats: ["unknown", "uncertain_position"] },
  { name: "garbage line", lines: ["G0 X#1"], verdict: "confirm", cats: ["unknown"] },
  { name: "block delete", lines: ["/G0 X1"], verdict: "confirm", cats: ["unknown"] },
  { name: "unknown $ command", lines: ["$RST=#"], verdict: "confirm", cats: ["unknown"] },
  { name: "canned cycle", lines: ["G81 X10 Y10 Z-2 R2 F100"], snap: LOW, verdict: "confirm", cats: ["unknown"] },
  { name: "G28 stored position unknown", lines: ["G28"], verdict: "confirm", cats: ["uncertain_position"] },
  { name: "A axis rotation", lines: ["G0 A90"], verdict: "confirm", cats: ["unknown"] },
  { name: "G1 without feed", lines: ["G1 Z-5"], verdict: "confirm", cats: ["z_down", "unknown"] },
  { name: "realtime hold char", lines: ["!"], verdict: "confirm", cats: ["unknown"] },
  { name: "multiline string split", lines: ["G53 G0 Z-1\nG91 G0 Z-5"], verdict: "confirm", cats: ["z_down"] },

  { name: "G53 while G91 is modal asks (firmware unverified)", lines: ["G91", "G53 G0 Z-1"], snap: LOW, verdict: "confirm", cats: ["unknown"] },
  { name: "laser test M323", lines: ["M323"], verdict: "confirm", cats: ["laser"], not: ["unknown"] },
  { name: "laser test M324", lines: ["M324"], verdict: "confirm", cats: ["laser"], not: ["unknown"] },
  { name: "Z1 probe macro M495", lines: ["M495 X0 Y0"], verdict: "confirm", cats: ["probe"] },
  { name: "Z1 probe macro M495.3", lines: ["M495.3"], verdict: "confirm", cats: ["probe"], not: ["unknown"], end: null },
  { name: "Z1 probe macro M480.2", lines: ["M480.2"], verdict: "confirm", cats: ["probe"], not: ["unknown"] },
  { name: "after Z1 probe macro, moves uncertain", lines: ["M495.3", "G91 G0 Z1"], verdict: "confirm", cats: ["probe", "uncertain_position"] },
  { name: "M490.1 tool change wait", lines: ["M490.1"], verdict: "confirm", cats: ["tool_change"], not: ["unknown"] },
  { name: "M490.2 tool change continue", lines: ["M490.2"], verdict: "confirm", cats: ["tool_change"], not: ["unknown"] },
  ...["M821", "M822", "M801", "M802", "M811", "M812", "M831", "M832", "M841", "M842", "M851", "M852", "M861", "M862", "M331", "M332"].map(
    (m): Case => ({ name: `accessory ${m} auto`, lines: [m], verdict: "auto", not: ["unknown"], end: { x: -1, y: -1, z: -1 } }),
  ),
  { name: "accessory with a move on the same line", lines: ["M821 G53 G0 Z-1"], snap: LOW, verdict: "auto", cats: ["z_up"] },
  { name: "accessory with a plunge still asks", lines: ["M801 G91 G1 Z-2.5 F200"], verdict: "confirm", cats: ["z_down"], reason: /down 2\.5 mm/ },
  { name: "real Z1 envelope: G53 Z-1 at home in travel", lines: ["G53 G0 Z-1"], cfg: { travel: { min: { x: -206, y: -206, z: -102 }, max: { x: -1, y: -1, z: -1 } } }, verdict: "auto" },
  { name: "real Z1 envelope: Z-102.5 out", lines: ["G53 G0 Z-102.5"], cfg: { travel: { min: { x: -206, y: -206, z: -102 }, max: { x: -1, y: -1, z: -1 } } }, verdict: "blocked", cats: ["out_of_travel"] },
  // ---- uncertain position: snapshot mpos unknown
  { name: "unknown mpos: G53 Z-1 still confirm", lines: ["G53 G0 Z-1"], snap: { mpos: undefined }, verdict: "confirm", cats: ["uncertain_position"], end: null },
  { name: "unknown mpos: relative", lines: ["G91 G0 Z-1"], snap: { mpos: undefined }, verdict: "confirm", cats: ["uncertain_position"] },
  { name: "unknown mpos: absolute out of travel still blocked", lines: ["G53 G0 X-500"], snap: { mpos: undefined }, verdict: "blocked", cats: ["out_of_travel", "uncertain_position"] },
  { name: "unknown mpos: work target out of travel blocked", lines: ["G0 X300"], snap: { mpos: undefined }, verdict: "blocked", cats: ["out_of_travel"] },
  { name: "unknown mpos: reads auto", lines: ["?", "version"], snap: { mpos: undefined }, verdict: "auto", end: null },
  { name: "NaN mpos treated unknown", lines: ["G53 G0 Z-1"], snap: { mpos: { x: NaN, y: 0, z: 0 } }, verdict: "confirm", cats: ["uncertain_position"] },

  // ---- missing / bad WCS
  { name: "missing active WCS: work move uncertain", lines: ["G0 X10"], snap: { wcsOffsets: {} }, verdict: "confirm", cats: ["uncertain_position"] },
  { name: "missing active WCS: G53 move fine", lines: ["G53 G0 X-50"], snap: { wcsOffsets: {} }, verdict: "auto", cats: ["xy_at_clearance"] },
  { name: "missing active WCS: relative fine", lines: ["G91 G0 X-5"], snap: { wcsOffsets: {} }, verdict: "auto", cats: ["xy_at_clearance"] },
  { name: "missing other WCS used", lines: ["G57 G0 X1"], snap: { wcsOffsets: { G54 } }, verdict: "confirm", cats: ["uncertain_position"] },
  { name: "missing WCS set by G10 L20 P0 then used", lines: ["G10 L20 P0 X0 Y0 Z0", "G0 X-10 Y-10"], snap: { wcsOffsets: {} }, verdict: "confirm", cats: ["offset_write", "xy_at_clearance"], not: ["uncertain_position"], end: { x: -11, y: -11, z: -1 } },
  { name: "invalid active WCS name", lines: ["G0 X10"], snap: { activeWcs: "G54.1" }, verdict: "confirm", cats: ["uncertain_position"] },
  { name: "tool offset applied", lines: ["G0 Z70"], snap: { toolOffsetZ: -5, mpos: { x: -1, y: -1, z: -60 } }, verdict: "auto", cats: ["z_up"], end: { z: -15 } },
  { name: "NaN tool offset makes work Z uncertain", lines: ["G0 Z70"], snap: { toolOffsetZ: NaN, mpos: { x: -1, y: -1, z: -60 } }, verdict: "confirm", cats: ["uncertain_position"] },

  // ---- toggles
  { name: "toggle z_down off", lines: ["G91 G0 Z-5"], cfg: { confirm: { z_down: false } }, verdict: "auto", cats: ["z_down"], reason: /turned off/ },
  { name: "toggle spindle off", lines: ["M3 S1000"], cfg: { confirm: { spindle: false } }, verdict: "auto", cats: ["spindle"] },
  { name: "toggle true still confirm", lines: ["M3 S1000"], cfg: { confirm: { spindle: true } }, verdict: "confirm" },
  { name: "toggle other cat irrelevant", lines: ["M3 S1000"], cfg: { confirm: { probe: false } }, verdict: "confirm" },
  { name: "toggle probe off", lines: ["G38.2 Z-5 F100"], cfg: { confirm: { probe: false } }, verdict: "auto", cats: ["probe"] },
  { name: "toggle doesn't affect blocked", lines: ["G53 G0 Z-200"], cfg: { confirm: { z_down: false } }, verdict: "blocked", cats: ["out_of_travel"] },
  { name: "toggle doesn't affect uncertain_position", lines: ["G91 G0 Z-1"], snap: { mpos: undefined }, cfg: { confirm: { z_down: false, unknown: false } }, verdict: "confirm", cats: ["uncertain_position"] },
  { name: "toggle partial: one of two cats", lines: ["G91 G0 Z-5", "M3 S100"], cfg: { confirm: { z_down: false } }, verdict: "confirm", cats: ["z_down", "spindle"] },
  { name: "toggle unknown off", lines: ["M777"], cfg: { confirm: { unknown: false } }, verdict: "auto" },
  { name: "custom clearance lower", lines: ["G0 X10 Y10"], snap: LOW, cfg: { clearanceZ: -70 }, verdict: "auto", cats: ["xy_at_clearance"] },
  { name: "custom travel", lines: ["G53 G0 X-350"], cfg: { travel: { min: { x: -300, y: -300, z: -150 }, max: { x: 0, y: 0, z: 0 } } }, verdict: "blocked", cats: ["out_of_travel"] },

  // ---- strictest wins
  { name: "multi-line: auto + confirm", lines: ["G53 G0 Z-1", "G53 G0 X-100 Y-80", "G91 G0 Z-10"], verdict: "confirm", cats: ["xy_at_clearance", "z_down"], end: { x: -100, y: -80, z: -11 } },
  { name: "multi-line: confirm + blocked", lines: ["M3 S100", "G53 G0 X-999"], verdict: "blocked", cats: ["spindle", "out_of_travel"] },
  { name: "multi-line: second move from predicted pos", lines: ["G91 G0 Z-10", "G0 X-5"], verdict: "confirm", cats: ["z_down", "xy_below_clearance"] },
  { name: "rod measure: retract, move, probe", snap: LOW, lines: ["G53 G0 Z-1", "G53 G0 X-200 Y-150", "G91 G38.2 Z-100 F150"], verdict: "confirm", cats: ["z_up", "xy_at_clearance", "probe"] },
  { name: "G91 persists across lines", lines: ["G91", "G0 Z-1"], verdict: "confirm", cats: ["z_down"], end: { z: -2 } },
  { name: "N line numbers and checksum-free", lines: ["N10 G53 G0 Z-1"], snap: LOW, verdict: "auto", cats: ["z_up"] },
];

// Z1 firmware quirks and probe registration (brief sections 4, 8 and 12; research/tool-state.md).
const quirkCases: Case[] = [
  // ---- G10 L2: never sent (re-bases REFMZ, readout jumps by the old TLO)
  { name: "L2 P0 Z blocked, predicts the jump", lines: ["G10 L2 P0 Z-46.975"], snap: { toolOffsetZ: 10.569 }, verdict: "blocked", cats: ["unsafe_offset"], reason: /jump by 10\.569 mm.*G10 L20 P0 Z45\.975/ },
  { name: "L2 P1 XY blocked, L20 suggested", lines: ["G10 L2 P1 X-100 Y-50"], verdict: "blocked", cats: ["unsafe_offset"], reason: /G10 L20 P0 X99 Y49/ },
  { name: "L2 without P blocked", lines: ["G10 L2 Z0"], verdict: "blocked", cats: ["unsafe_offset"] },
  { name: "L2 lowercase run-together blocked", lines: ["g10l2p1z0"], verdict: "blocked", cats: ["unsafe_offset"] },
  { name: "L2 inside a multi-line step blocks the step", lines: ["G53 G0 Z-1", "G10 L2 P1 Z-40"], verdict: "blocked", cats: ["unsafe_offset", "offset_write"] },
  { name: "L2 unknown position: generic L20 advice", lines: ["G10 L2 P0 Z-40"], snap: { mpos: undefined }, verdict: "blocked", cats: ["unsafe_offset"], reason: /with the work value you want/ },
  { name: "L2 in an unparseable line still blocked", lines: ["G10 L2 P1 Z#5"], verdict: "blocked", cats: ["unsafe_offset"] },
  { name: "L20 P0 still confirm", lines: ["G10 L20 P0 Z0"], verdict: "confirm", cats: ["offset_write"], not: ["unsafe_offset"] },
  { name: "L20 without P (= P0) confirm", lines: ["G10 L20 Z0"], verdict: "confirm", cats: ["offset_write"], not: ["unsafe_offset"] },

  // ---- G10 L20 Pn: cumulative into a WCS that is not active
  { name: "L20 P1 with G54 active: confirm", lines: ["G10 L20 P1 Z0"], verdict: "confirm", cats: ["offset_write"], not: ["unsafe_offset"] },
  { name: "L20 P2 with G54 active: blocked", lines: ["G10 L20 P2 Z0"], verdict: "blocked", cats: ["unsafe_offset"], reason: /cumulative store into a non-active WCS.*G54 work position.*G55.*Select G55 first/ },
  { name: "L20 P2 with G55 active: confirm", lines: ["G10 L20 P2 X0 Y0"], snap: { activeWcs: "G55" }, verdict: "confirm", cats: ["offset_write"], not: ["unsafe_offset"] },
  { name: "L20 P1 with G55 active: blocked", lines: ["G10 L20 P1 Z0"], snap: { activeWcs: "G55" }, verdict: "blocked", cats: ["unsafe_offset"], reason: /G55 work position/ },
  { name: "L20 P7 (G59.1) blocked", lines: ["G10 L20 P7 Z0"], verdict: "blocked", cats: ["unsafe_offset"], reason: /G59\.1/ },
  { name: "L20 P1 with unknown active WCS: blocked", lines: ["G10 L20 P1 Z0"], snap: { activeWcs: "G54.1" }, verdict: "blocked", cats: ["unsafe_offset"], reason: /active \(unknown\)/ },
  { name: "select then L20 P2 in the same step: active is G55", lines: ["G55", "G10 L20 P2 Z0"], verdict: "confirm", cats: ["offset_write"], not: ["unsafe_offset"] },
  { name: "WCS select and G10 on one line blocked", lines: ["G55 G10 L20 P2 Z0"], verdict: "blocked", cats: ["unsafe_offset"], reason: /same line/ },

  // ---- M6 Tn when Tn is already in
  { name: "M6 T1 with T1 active: confirm with reason", lines: ["M6 T1"], snap: { tool: 1, probe: { registered: false, alive: undefined } }, verdict: "confirm", cats: ["tool_change"], reason: /firmware will skip the change.*M493\.2/ },
  { name: "T1 M6 with T1 active: confirm with reason", lines: ["T1 M6"], snap: { tool: 1, probe: { registered: false, alive: undefined } }, verdict: "confirm", reason: /already the active tool/ },
  { name: "M6 T2 with T1 active: plain tool change", lines: ["M6 T2"], snap: { tool: 1, probe: { registered: false, alive: undefined } }, verdict: "confirm", cats: ["tool_change"], not: [] },
  { name: "M6 with unknown tool: plain tool change", lines: ["M6 T1"], snap: { tool: undefined }, verdict: "confirm", cats: ["tool_change"] },
  { name: "M6 without T on the line flagged", lines: ["T2", "M6"], verdict: "confirm", cats: ["tool_change"], reason: /no T word on the same line/ },
  { name: "M493.2 relabel then M6 is a real change", lines: ["M493.2 T-1", "M6 T1"], snap: { tool: 1, probe: { registered: false, alive: undefined } }, verdict: "confirm", cats: ["tool_change"] },
  { name: "M491 measures (confirm, moves)", lines: ["M491"], verdict: "confirm", cats: ["tool_change"], not: ["unknown"], end: null },
  { name: "M491 unhomed blocked", lines: ["M491"], snap: { homed: false }, verdict: "blocked", cats: ["unhomed_motion"] },
  { name: "M498 is a read", lines: ["M498"], verdict: "auto", cats: ["read"], end: { x: -1, y: -1, z: -1 } },
  { name: "M498.2 (erase EEPROM) is always blocked", lines: ["M498.2"], verdict: "blocked", cats: ["denylisted"] },
  { name: "M492.3 asks (it halts on failure)", lines: ["M492.3"], verdict: "confirm", cats: ["raw"], not: ["unknown"] },

  // ---- probing needs a registered, alive probe (fail closed)
  { name: "probe with unknown probe state blocked", lines: ["G38.2 Z-5 F100"], snap: { probe: undefined }, verdict: "blocked", cats: ["probe_not_ready"], reason: /Probe state unknown.*run a probe check/ },
  { name: "probe with T2 active blocked, names the tool", lines: ["G38.2 Z-5 F100"], snap: { tool: 2, probe: { registered: false, alive: undefined } }, verdict: "blocked", cats: ["probe_not_ready"], reason: /active tool is T2.*Even with the probe in the spindle.*M493\.2 T9999/ },
  { name: "probe with dead signal blocked", lines: ["G38.2 Z-5 F100"], snap: { probe: { registered: true, alive: false } }, verdict: "blocked", cats: ["probe_not_ready"], reason: /signal check failed.*reseat, retry, or test.*diagnostics/ },
  { name: "probe registered, signal unchecked: confirm", lines: ["G38.2 Z-5 F100"], snap: { probe: { registered: true, alive: undefined } }, verdict: "confirm", cats: ["probe"], not: ["probe_not_ready"] },
  { name: "wired probe T0 registered: confirm", lines: ["G38.2 Z-5 F100"], snap: { tool: 0, probe: { registered: true, alive: true } }, verdict: "confirm", cats: ["probe"] },
  { name: "Z1 probe macro with unregistered probe blocked", lines: ["M495.3"], snap: { tool: 3, probe: { registered: false, alive: undefined } }, verdict: "blocked", cats: ["probe_not_ready"] },
  { name: "M480.2 with unknown probe blocked", lines: ["M480.2"], snap: { probe: undefined }, verdict: "blocked", cats: ["probe_not_ready"] },
  { name: "probe toggle off does not unblock", lines: ["G38.2 Z-5 F100"], snap: { probe: undefined }, cfg: { confirm: { probe: false } }, verdict: "blocked", cats: ["probe_not_ready"] },
  { name: "M6 T9999 in the plan registers the probe for later lines", lines: ["M6 T9999", "G53 G0 Z-1", "G38.2 Z-5 F100"], snap: { tool: 2, probe: { registered: false, alive: undefined } }, verdict: "confirm", cats: ["tool_change", "probe"], not: ["probe_not_ready"] },
  { name: "M493.2 T9999 registers (signal unchecked)", lines: ["M493.2 T9999", "G38.2 Z-5 F100"], snap: { tool: 2, probe: { registered: false, alive: undefined } }, verdict: "confirm", not: ["probe_not_ready"] },
  { name: "M6 T2 unregisters the probe for later lines", lines: ["M6 T2", "G53 G0 Z-1", "G38.2 Z-5 F100"], verdict: "blocked", cats: ["probe_not_ready"], reason: /active tool is T2/ },
];

describe("firmware quirks and probe registration", () => {
  for (const c of quirkCases) {
    it(c.name, () => {
      const v = classifyStep(snap(c.snap), step(c.lines), cfg(c.cfg));
      const info = JSON.stringify(v);
      expect(v.verdict, info).toBe(c.verdict);
      for (const cat of c.cats ?? []) expect(v.categories, info).toContain(cat);
      for (const cat of c.not ?? []) expect(v.categories, info).not.toContain(cat);
      if (c.reason) expect(v.reasons.join(" | "), info).toMatch(c.reason);
      if (c.end === null) expect(v.predictedEnd, info).toBeUndefined();
      else if (c.end) for (const k of Object.keys(c.end) as (keyof Vec3)[]) expect(v.predictedEnd?.[k], `${k} ${info}`).toBeCloseTo(c.end[k]!, 6);
    });
  }

  it("register-then-probe plan: probe step allowed after the relabel step", () => {
    const plan = classifyPlan(
      snap({ tool: 2, probe: { registered: false, alive: undefined } }),
      [step(["M493.2 T9999"]), step(["M491"]), step(["G53 G0 Z-1"]), step(["G38.2 Z-5 F100"])],
      CFG,
    );
    // After M491 (unmodelled macro motion) positions are uncertain, so the retract asks too.
    expect(plan.steps.map((s) => s.verdict)).toEqual(["confirm", "confirm", "confirm", "confirm"]);
    expect(plan.steps[3]!.categories).toContain("probe");
    expect(plan.steps[3]!.categories).not.toContain("probe_not_ready");
  });

  it("probe plan from an unregistered state is rejected at the probe step", () => {
    const plan = classifyPlan(snap({ tool: 2, probe: { registered: false, alive: undefined } }), [step(["G53 G0 Z-1"]), step(["G38.2 Z-5 F100"])], CFG);
    expect(plan.steps.map((s) => s.verdict)).toEqual(["auto", "blocked"]);
    expect(plan.verdict).toBe("blocked");
  });

  it("a WCS select step changes which P number is allowed in later steps", () => {
    const plan = classifyPlan(snap(), [step(["G56"]), step(["G10 L20 P3 Z0"]), step(["G10 L20 P1 Z0"])], CFG);
    expect(plan.steps.map((s) => s.verdict)).toEqual(["auto", "confirm", "blocked"]);
  });
});

describe("classifyStep table", () => {
  for (const c of cases) {
    it(c.name, () => {
      const v = classifyStep(snap(c.snap), step(c.lines), cfg(c.cfg));
      const info = JSON.stringify(v);
      expect(v.verdict, info).toBe(c.verdict);
      for (const cat of c.cats ?? []) expect(v.categories, info).toContain(cat);
      for (const cat of c.not ?? []) expect(v.categories, info).not.toContain(cat);
      if (c.reason) expect(v.reasons.join(" | "), info).toMatch(c.reason);
      if (c.end === null) expect(v.predictedEnd, info).toBeUndefined();
      else if (c.end) {
        expect(v.predictedEnd, info).toBeDefined();
        for (const k of Object.keys(c.end) as (keyof Vec3)[]) expect(v.predictedEnd![k], `${k} ${info}`).toBeCloseTo(c.end[k]!, 6);
      }
      expect(v.reasons.length).toBeGreaterThanOrEqual(v.verdict === "auto" ? 0 : 1);
    });
  }
});

describe("Z probe flow plan", () => {
  const steps = [
    step(["G53 G0 Z-1"], "Retract to the top"),
    step(["G53 G0 X-100 Y-80"], "Move over the stock at clearance"),
    step(["G91 G0 Z-20"], "Lower toward the stock"),
    step(["G38.2 Z-30 F100"], "Probe down"),
    step(["G91 G0 Z2"], "Back off"),
    step(["G90 G53 G0 Z-1"], "Retract"),
  ];
  const plan = classifyPlan(snap({ mpos: { x: -50, y: -50, z: -30 } }), steps, CFG);

  it("verdicts per step", () => {
    expect(plan.steps.map((s) => s.verdict)).toEqual(["auto", "auto", "confirm", "confirm", "confirm", "auto"]);
    expect(plan.verdict).toBe("confirm");
  });
  it("categories", () => {
    expect(plan.steps[0]!.categories).toContain("z_up");
    expect(plan.steps[1]!.categories).toContain("xy_at_clearance");
    expect(plan.steps[2]!.categories).toContain("z_down");
    expect(plan.steps[3]!.categories).toContain("probe");
    expect(plan.steps[4]!.categories).toContain("uncertain_position");
    expect(plan.steps[5]!.categories).toContain("z_up");
  });
  it("chains predicted positions", () => {
    expect(plan.steps[0]!.predictedEnd).toEqual({ x: -50, y: -50, z: -1 });
    expect(plan.steps[1]!.predictedEnd).toEqual({ x: -100, y: -80, z: -1 });
    expect(plan.steps[2]!.predictedEnd).toEqual({ x: -100, y: -80, z: -21 });
    expect(plan.steps[3]!.predictedEnd).toBeUndefined();
    expect(plan.steps[4]!.predictedEnd).toBeUndefined();
    expect(plan.steps[5]!.predictedEnd).toEqual({ x: -100, y: -80, z: -1 });
  });
  it("descent prompt mentions 20 mm", () => {
    expect(defaultConfirmPrompt(steps[2]!, plan.steps[2]!, { x: -100, y: -80, z: -1 })).toBe(
      "Now moving down 20 mm toward the stock (Z -1.0 → -21.0 machine). Correct?",
    );
  });
  it("probe prompt", () => {
    // G91 is still modal from the previous step, so Z-30 is relative.
    expect(defaultConfirmPrompt(steps[3]!, plan.steps[3]!, undefined)).toBe("Probe down up to 30 mm at 100 mm/min. Correct?");
  });
  it("live re-classify of the back-off after the probe is auto", () => {
    const v = classifyStep(snap({ mpos: { x: -100, y: -80, z: -44.2 } }), steps[4]!, CFG);
    expect(v.verdict).toBe("auto");
    expect(v.categories).toEqual(["z_up"]);
    expect(v.predictedEnd).toEqual({ x: -100, y: -80, z: -42.2 });
  });
});

describe("re-home and measure a rod", () => {
  const steps = [
    step(["$H"], "Re-home"),
    step(["G53 G0 X-200 Y-150"], "Move over the rod"),
    step(["G53 G0 Z-60"], "Lower near the rod"),
    step(["G91 G38.2 Z-60 F150", "G90"], "Probe the rod top"),
    step(["G53 G0 Z-1"], "Retract"),
  ];
  it("from unhomed", () => {
    const plan = classifyPlan(snap({ homed: false, mpos: undefined }), steps, CFG);
    expect(plan.steps.map((s) => s.verdict)).toEqual(["confirm", "auto", "confirm", "confirm", "auto"]);
    expect(plan.steps[0]!.categories).toEqual(["homing"]);
    expect(plan.steps[0]!.predictedEnd).toEqual({ x: -1, y: -1, z: -1 });
    expect(plan.verdict).toBe("confirm");
  });
  it("without homing first, unhomed motion is blocked", () => {
    const plan = classifyPlan(snap({ homed: false }), steps.slice(1), CFG);
    expect(plan.verdict).toBe("blocked");
    expect(plan.steps.every((s) => s.categories.includes("unhomed_motion"))).toBe(true);
  });
});

describe("plan chaining", () => {
  it("modal G20 carries into the next step", () => {
    const plan = classifyPlan(snap(), [step(["G20"]), step(["G91 G0 X-1"])], CFG);
    expect(plan.steps[1]!.predictedEnd!.x).toBeCloseTo(-26.4, 6);
  });
  it("a later step can be blocked by an earlier predicted move", () => {
    const plan = classifyPlan(snap(), [step(["G53 G0 X-390"]), step(["G91 G0 X-20"])], CFG);
    expect(plan.steps.map((s) => s.verdict)).toEqual(["auto", "blocked"]);
    expect(plan.verdict).toBe("blocked");
  });
  it("after a job, the next step's motion is uncertain", () => {
    const plan = classifyPlan(snap(), [step(["play /sd/a.nc"]), step(["G91 G0 Z1"])], CFG);
    expect(plan.steps[1]!.categories).toContain("uncertain_position");
  });
  it("after a job, a G53 Z retract is still auto (units are re-stated)", () => {
    const plan = classifyPlan(snap(), [step(["play /sd/a.nc"]), step(["G21 G53 G0 Z-1"])], CFG);
    expect(plan.steps[1]!.verdict).toBe("auto");
  });
  it("after a job, $H re-establishes the position", () => {
    const plan = classifyPlan(snap(), [step(["play /sd/a.nc"]), step(["$H"]), step(["G21 G53 G0 X-50"])], CFG);
    expect(plan.steps[2]!.verdict).toBe("auto");
  });
  it("an empty plan is auto", () => {
    expect(classifyPlan(snap(), [], CFG)).toEqual({ steps: [], verdict: "auto" });
  });
  it("classifyStep matches the first step of classifyPlan", () => {
    const s = step(["G91 G0 Z-3"]);
    expect(classifyStep(snap(), s, CFG)).toEqual(classifyPlan(snap(), [s], CFG).steps[0]);
  });
});

describe("defaultConfirmPrompt", () => {
  const ask = (lines: string[], s: Partial<SafetySnapshot> = {}): string => {
    const st = step(lines);
    return defaultConfirmPrompt(st, classifyStep(snap(s), st, CFG), undefined);
  };
  it("spindle", () => expect(ask(["M3 S10000"])).toBe("Turn spindle on at 10000 rpm. Correct?"));
  it("job", () => expect(ask(["play /sd/gcodes/a.nc"])).toBe("Start the job /sd/gcodes/a.nc. Correct?"));
  it("diagonal plunge is one fragment", () => expect(ask(["G91 G0 X-10 Z-10"])).toMatch(/^Now moving down 10 mm while moving 10 mm in XY \(Z -1\.0 → -11\.0 machine\)\. Correct\?$/));
  it("several fragments", () => expect(ask(["M3 S1000", "G91 G0 Z-5"])).toMatch(/spindle.*; now moving down 5 mm.*Correct\?$/i));
  it("caps at 3 fragments", () => expect(ask(["M3 S1", "G91 G0 Z-1", "G92 X0", "M777", "T1 M6"])).toMatch(/and \d more\. Correct\?$/));
  it("foreign verdict re-derived from start", () => {
    const st = step(["G91 G0 Z-20"]);
    const v = { verdict: "confirm" as const, categories: ["z_down" as const], reasons: ["x"], predictedEnd: undefined };
    expect(defaultConfirmPrompt(st, v, { x: 0, y: 0, z: -1 })).toBe("Now moving down 20 mm toward the stock (Z -1.0 → -21.0 machine). Correct?");
  });
  it("foreign verdict without start uses reasons", () => {
    const v = { verdict: "confirm" as const, categories: [], reasons: ["do the thing"], predictedEnd: undefined };
    expect(defaultConfirmPrompt(step(["X"]), v, undefined)).toBe("Do the thing. Correct?");
  });
  it("falls back to the description", () => {
    const v = { verdict: "confirm" as const, categories: [], reasons: [], predictedEnd: undefined };
    expect(defaultConfirmPrompt(step([], "Lower the spindle."), v, undefined)).toBe("Lower the spindle. Correct?");
  });
});

describe("resolveConfig", () => {
  it("defaults", () => expect(resolveConfig(undefined)).toEqual(DEFAULT_SAFETY_CONFIG));
  it("merges toggles and keeps defaults", () => {
    const c = resolveConfig({ confirm: { z_down: false }, clearanceZ: -5 });
    expect(c.confirm).toEqual({ z_down: false });
    expect(c.clearanceZ).toBe(-5);
    expect(c.denylist).toEqual(DEFAULT_SAFETY_CONFIG.denylist);
  });
  it("ignores non-finite numbers", () => {
    expect(resolveConfig({ clearanceZ: NaN, clearanceTolerance: -1 }).clearanceZ).toBe(-1);
  });
  it("broken travel in a raw config fails closed", () => {
    const bad = { ...CFG, travel: { min: { x: NaN, y: -300, z: -150 }, max: { x: 0, y: 0, z: 0 } } };
    expect(classifyStep(snap(), step(["G53 G0 X-10"]), bad).verdict).toBe("blocked");
  });
});

// ---------------------------------------------------------------- fuzz

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

const PIECES = ["G0", "G1", "G2", "G3", "G38.2", "G53", "G91", "G90", "G20", "G21", "G10", "L20", "L2", "P1", "G92", "G28", "G28.2", "G81",
  "M3", "M5", "M6", "M321", "M777", "T1", "X", "Y", "Z", "A", "I", "J", "R", "F", "S", "Q", "$J=", "$H", "$X", "$#", "play", "ls", "?", "#", "[",
  "(", ")", ";", "*", "-", ".", "/", "%", "N5", " ", "1", "-5", "100", "1e9", "-0", "NaN", "\u0000", "é", "\t", "config-set", "G55", "G59"];

describe("fuzz: never throws, never auto for anything that moves", () => {
  const r = rng(12345);
  const pick = <T,>(a: readonly T[]): T => a[Math.floor(r() * a.length)]!;
  const snaps: SafetySnapshot[] = [snap(), snap(LOW), snap({ mpos: undefined }), snap({ homed: false }), snap({ wcsOffsets: {} })];
  it("2000 random steps", () => {
    for (let n = 0; n < 2000; n++) {
      const lines: string[] = [];
      const nl = 1 + Math.floor(r() * 3);
      for (let l = 0; l < nl; l++) {
        let s = "";
        const np = 1 + Math.floor(r() * 6);
        for (let k = 0; k < np; k++) s += pick(PIECES) + (r() < 0.5 ? String(Math.round((r() - 0.5) * 400)) : "") + (r() < 0.5 ? " " : "");
        lines.push(s);
      }
      const sn = pick(snaps);
      const st = step(lines);
      let v!: ReturnType<typeof classifyStep>;
      expect(() => (v = classifyStep(sn, st, CFG)), JSON.stringify(lines)).not.toThrow();
      expect(["auto", "confirm", "blocked"]).toContain(v.verdict);
      expect(() => defaultConfirmPrompt(st, v, sn.mpos)).not.toThrow();
      if (v.verdict === "auto") {
        // Cross-check with the interpreter: an auto step may only move up, or move XY at clearance from a known position.
        const motion = v.categories.filter((c) => !["read", "z_up", "xy_at_clearance", "spindle"].includes(c));
        expect(motion, JSON.stringify({ lines, v })).toEqual([]);
        if (v.categories.includes("z_up") || v.categories.includes("xy_at_clearance")) {
          expect(sn.homed, JSON.stringify(lines)).toBe(true);
        }
      }
    }
  });
  it("garbage inputs of the wrong type", () => {
    const weird: unknown[] = [null, undefined, 5, "G0 X1", { gcode: null }, { gcode: [null, 5, {}] }, { gcode: "G91 G0 Z-5" }];
    for (const w of weird) {
      expect(() => classifyStep(snap(), w as StepInput, CFG)).not.toThrow();
      expect(() => classifyPlan(null as unknown as SafetySnapshot, [w as StepInput], {} as SafetyConfig)).not.toThrow();
    }
    expect(classifyStep(snap(), { gcode: "G91 G0 Z-5" } as unknown as StepInput, CFG).verdict).toBe("confirm");
    expect(classifyPlan(snap(), null as unknown as StepInput[], CFG)).toEqual({ steps: [], verdict: "auto" });
    // A config with no travel blocks all motion rather than allowing it.
    expect(classifyStep(snap(), step(["G53 G0 Z-1"]), {} as SafetyConfig).verdict).not.toBe("auto");
  });
  it("random moves from known positions: auto only when safe", () => {
    const r2 = rng(999);
    for (let n = 0; n < 1000; n++) {
      const start = { x: -1 - r2() * 398, y: -1 - r2() * 298, z: -1 - (r2() < 0.5 ? 0 : r2() * 148) };
      const tgt = { x: -r2() * 420, y: -r2() * 320, z: r2() < 0.3 ? -1 : -r2() * 160 };
      const axes = ["X", "Y", "Z"].filter(() => r2() < 0.6);
      if (axes.length === 0) continue;
      const line = "G53 G0 " + axes.map((a) => `${a}${tgt[a.toLowerCase() as "x"].toFixed(3)}`).join(" ");
      const v = classifyStep(snap({ mpos: start }), step([line]), CFG);
      const end = { x: axes.includes("X") ? +tgt.x.toFixed(3) : start.x, y: axes.includes("Y") ? +tgt.y.toFixed(3) : start.y, z: axes.includes("Z") ? +tgt.z.toFixed(3) : start.z };
      const out = end.x < -400 || end.y < -300 || end.z < -150 || end.x > 0 || end.y > 0 || end.z > 0;
      const down = end.z < start.z - 1e-6;
      const xy = Math.abs(end.x - start.x) > 1e-6 || Math.abs(end.y - start.y) > 1e-6;
      const low = Math.min(start.z, end.z) < -1.05;
      const expected: Verdict = out ? "blocked" : down || (xy && low) ? "confirm" : "auto";
      expect(v.verdict, `${JSON.stringify(start)} ${line}`).toBe(expected);
    }
  });
});
