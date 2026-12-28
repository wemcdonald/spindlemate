import { describe, expect, it } from "vitest";
import { DEFAULT_SAFETY_CONFIG, type KnownSurface, type RiskCategory, type SafetyConfig, type SafetySnapshot, type StepInput, type Vec3, type Verdict } from "@spindlemate/protocol";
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
  { name: "G91 Z-20 descends", lines: ["G91 G0 Z-20"], verdict: "confirm", cats: ["z_down"], reason: /^Lowers the head 20 mm, from machine Z -1\.0 to -21\.0 \(work Z 59\.0, G54\)$/, end: { z: -21 } },
  { name: "G38.2 probe", lines: ["G91 G38.2 Z-30 F100"], snap: { mpos: { x: -100, y: -80, z: -21 } }, verdict: "confirm", cats: ["probe"], reason: /Probes down up to 30 mm at 100 mm\/min \(machine Z -21\.0 → -51\.0\)/, end: null },
  { name: "G38.3 probe X", lines: ["G91 G38.3 X-10 F50"], snap: { mpos: { x: -100, y: -80, z: -21 } }, verdict: "confirm", cats: ["probe"], reason: /Probes left \(-X\) up to 10 mm at 50 mm\/min \(machine X -100\.0 → -110\.0\)/ },
  { name: "probe target out of travel", lines: ["G53 G38.2 Z-200 F100"], verdict: "blocked", cats: ["probe", "out_of_travel"] },
  { name: "G91 Z2 after known probe contact", lines: ["G91 G0 Z2"], snap: { mpos: { x: -100, y: -80, z: -45.3 } }, verdict: "auto", cats: ["z_up"], end: { z: -43.3 } },
  // The probe stops between Z -21 and -51, so the back-off ends between -19 and -49: checkable, but not predictable.
  { name: "probe then retract in same step", lines: ["G38.2 Z-30 F100", "G91 G0 Z2"], snap: { mpos: { x: -100, y: -80, z: -21 } }, verdict: "confirm", cats: ["probe", "z_up"], not: ["uncertain_position"], end: null },
  { name: "probe then G53 Z-1 same step", lines: ["G91 G38.2 Z-30 F100", "G53 G0 Z-1"], snap: { mpos: { x: -100, y: -80, z: -21 } }, verdict: "confirm", cats: ["probe", "z_up"], not: ["uncertain_position"], end: { x: -100, y: -80, z: -1 } },

  // ---- Z moves
  { name: "absolute work Z up", lines: ["G0 Z75"], snap: LOW, verdict: "auto", cats: ["z_up"], end: { z: -5 } },
  { name: "absolute work Z down", lines: ["G0 Z5"], verdict: "confirm", cats: ["z_down"], reason: /Lowers the head 74 mm.*\(work Z 5\.0, G54\)/ },
  { name: "G1 Z down", lines: ["G1 Z-5 F300"], verdict: "confirm", cats: ["z_down"] },
  { name: "Z down tiny", lines: ["G91 G0 Z-0.01"], verdict: "confirm", cats: ["z_down"] },
  { name: "Z above travel blocked", lines: ["G53 G0 Z5"], verdict: "blocked", cats: ["out_of_travel"], reason: /Z 5\.0/ },
  { name: "Z below travel blocked", lines: ["G53 G1 Z-151 F100"], verdict: "blocked", cats: ["out_of_travel", "z_down"] },
  { name: "relative Z up past top blocked", lines: ["G91 G0 Z3"], verdict: "blocked", cats: ["out_of_travel"] },

  // ---- XY moves
  { name: "XY below clearance", lines: ["G0 X10 Y10"], snap: LOW, verdict: "confirm", cats: ["xy_below_clearance"], reason: /^Moves 40 mm left \(-X\) and 40 mm toward the front \(-Y\) below the safe travel height, with the head at machine Z -60\.0 \(work Z 20\.0, G54\); safe travel is machine Z -1\.0 or higher$/ },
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
  { name: "$J relative Z down", lines: ["$J=G91 Z-5 F500"], verdict: "confirm", cats: ["z_down"], reason: /Lowers the head 5 mm/ },
  { name: "$J default relative X at clearance", lines: ["$J X-10 F1000"], verdict: "auto", cats: ["xy_at_clearance"], end: { x: -11 } },
  { name: "$J G53 Z up", lines: ["$J=G53 Z-1 F1000"], snap: LOW, verdict: "auto", cats: ["z_up"] },
  { name: "$J XY below clearance", lines: ["$J=G91 X5 F500"], snap: LOW, verdict: "confirm", cats: ["xy_below_clearance"] },
  { name: "$J out of travel", lines: ["$J=G91 X10 F500"], verdict: "blocked", cats: ["out_of_travel"] },
  { name: "$J malformed", lines: ["$J=G91 Q5"], verdict: "confirm", cats: ["unknown"] },
  { name: "$J inch", lines: ["$J=G20 G91 Z-1 F10"], verdict: "confirm", cats: ["z_down"], reason: /25\.4 mm/ },

  // ---- units
  { name: "G20 inch Z down", lines: ["G20 G91 G0 Z-1"], verdict: "confirm", cats: ["z_down"], reason: /Lowers the head 25\.4 mm/, end: { z: -26.4 } },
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
  { name: "M3 S10000", lines: ["M3 S10000"], verdict: "confirm", cats: ["spindle"], reason: /Starts the spindle at 10000 rpm/ },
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
  { name: "accessory with a plunge still asks", lines: ["M801 G91 G1 Z-2.5 F200"], verdict: "confirm", cats: ["z_down"], reason: /Lowers the head 2\.5 mm/ },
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
    expect(plan.steps.map((s) => s.verdict)).toEqual(["auto", "auto", "confirm", "confirm", "auto", "auto"]);
    expect(plan.verdict).toBe("confirm");
  });
  it("categories", () => {
    expect(plan.steps[0]!.categories).toContain("z_up");
    expect(plan.steps[1]!.categories).toContain("xy_at_clearance");
    expect(plan.steps[2]!.categories).toContain("z_down");
    expect(plan.steps[3]!.categories).toContain("probe");
    // Bounded by the probe segment (Z -51..-21), so the 2 mm back-off is a checked rise.
    expect(plan.steps[4]!.categories).toEqual(["z_up"]);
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
      "Lowers the head 20 mm, from machine Z -1.0 to -21.0 (work Z 59.0, G54). Correct?",
    );
  });
  it("probe prompt", () => {
    // G91 is still modal from the previous step, so Z-30 is relative.
    expect(defaultConfirmPrompt(steps[3]!, plan.steps[3]!, undefined)).toBe("Probes down up to 30 mm at 100 mm/min (machine Z -21.0 → -51.0). Correct?");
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

describe("laser mode", () => {
  it("M3 in laser mode is a laser step; M5 turns the laser off", () => {
    const v = classifyStep(snap({ laserMode: true, tool: 8888 }), step(["M3 S0.3", "M5"]), CFG);
    expect(v.categories).toContain("laser");
    expect(v.categories).not.toContain("spindle");
    expect(v.reasons.join(" ")).toMatch(/Turns the laser off/);
  });
  it("the G92 shift from the snapshot moves work Z (laser mode's Z -7)", () => {
    // G55 Z -50, G92 Z -7: work Z 0 is machine Z -57
    const s = snap({ activeWcs: "G55", g92Offset: { x: 0, y: 0, z: -7 }, mpos: { x: -100, y: -100, z: -20 } });
    const v = classifyStep(s, step(["G0 Z0"]), CFG);
    expect(v.predictedEnd?.z).toBeCloseTo(-57, 6);
  });
});

describe("a Z zero older than the tool setter's reference", () => {
  const rebased = { zRebased: { G54: 12.385 } };
  it("asks before a file that uses that origin plays, and before lowering Z in it, once per plan", () => {
    const v = classifyStep(snap({ ...rebased, fileWcs: { "/sd/gcodes/a.nc": ["G54"] } }), step(["play /sd/gcodes/a.nc"]), CFG);
    expect(v.verdict).toBe("confirm");
    expect(v.reasons.join(" ")).toMatch(/Work origin 1 \(G54\)'s Z zero was set before the tool setter's reference moved 12\.385 mm.*go 12\.385 mm deeper.*Set its Z zero again first/);
    const other = classifyStep(snap({ ...rebased, fileWcs: { "/sd/gcodes/b.nc": ["G55"] } }), step(["play /sd/gcodes/b.nc"]), CFG);
    expect(other.reasons.join(" ")).not.toMatch(/tool setter's reference/);
    const plan = classifyPlan(snap(rebased), [step(["G90 G0 Z5"]), step(["G90 G0 Z2"])], CFG);
    expect(plan.steps[0]!.reasons.join(" ")).toMatch(/tool setter's reference moved 12\.385 mm/);
    expect(plan.steps[1]!.reasons.join(" ")).not.toMatch(/tool setter's reference/);
    // a machine-coordinate move doesn't depend on the work origin
    expect(classifyStep(snap(rebased), step(["G53 G0 Z-5"]), CFG).reasons.join(" ")).not.toMatch(/tool setter's reference/);
  });
});

describe("defaultConfirmPrompt", () => {
  const ask = (lines: string[], s: Partial<SafetySnapshot> = {}): string => {
    const st = step(lines);
    return defaultConfirmPrompt(st, classifyStep(snap(s), st, CFG), undefined);
  };
  it("spindle", () => expect(ask(["M3 S10000"])).toBe("Starts the spindle at 10000 rpm. Correct?"));
  it("job", () => expect(ask(["play /sd/gcodes/a.nc"])).toBe("Starts the job /sd/gcodes/a.nc. Correct?"));
  it("laser: power, not rpm, when laser mode is on", () => {
    expect(ask(["M3 S0.3"], { laserMode: true, tool: 8888 })).toBe("Fires the laser at 30 % power (S0.3). Correct?");
    expect(ask(["M3 S0.3"], { tool: 8888 })).toBe("Fires the laser at 30 % power (S0.3) if laser mode is on (otherwise it starts the spindle). Correct?");
    expect(ask(["M3 S10000"], { laserMode: false, tool: 8888 })).toBe("Starts the spindle at 10000 rpm. Correct?");
    expect(ask(["M321", "M3 S0.5"], { laserMode: false })).toMatch(/Turn on laser mode \(M321\).*; fires the laser at 50 % power \(S0\.5\)\. Correct\?$/);
  });

  it("diagonal plunge is one fragment", () => expect(ask(["G91 G0 X-10 Z-10"])).toMatch(/^Lowers the head 10 mm while moving 10 mm left \(-X\), from machine Z -1\.0 to -11\.0 \(work Z 69\.0, G54\)\. Correct\?$/));
  it("several fragments", () => expect(ask(["M3 S1000", "G91 G0 Z-5"])).toMatch(/^Starts the spindle.*; lowers the head 5 mm.*Correct\?$/));
  it("caps at 3 fragments", () => expect(ask(["M3 S1", "G91 G0 Z-1", "G92 X0", "M777", "T1 M6"])).toMatch(/and \d more\. Correct\?$/));
  it("foreign verdict re-derived from start", () => {
    const st = step(["G91 G0 Z-20"]);
    const v = { verdict: "confirm" as const, categories: ["z_down" as const], reasons: ["x"], predictedEnd: undefined };
    expect(defaultConfirmPrompt(st, v, { x: 0, y: 0, z: -1 })).toBe("Lowers the head 20 mm, from machine Z -1.0 to -21.0. Correct?");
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

// After a probe, the stop point is bounded by the probe segment (start .. target), not unknown.
describe("probe bounds", () => {
  const RANK: Record<Verdict, number> = { auto: 0, confirm: 1, blocked: 2 };
  const plan = (start: Vec3, steps: string[][], c: SafetyConfig = CFG) => classifyPlan(snap({ mpos: start }), steps.map((g) => step(g)), c);

  it("(1) probe -Z, relative lift, G53 retract: lift is a checked rise, retract predictable", () => {
    const p = plan({ x: -100, y: -80, z: -21 }, [["G38.2 Z-30 F100"], ["G91 G0 Z3"], ["G90 G53 G0 Z-1"]]);
    expect(p.steps.map((s) => s.verdict)).toEqual(["confirm", "auto", "auto"]);
    expect(p.steps[1]!.categories).toEqual(["z_up"]);
    expect(p.steps[1]!.reasons.join(" ")).toMatch(/earlier probe could have stopped/);
    // Still not predictable while it depends on the contact point (executor skips the deviation check).
    expect(p.steps[0]!.predictedEnd).toBeUndefined();
    expect(p.steps[1]!.predictedEnd).toBeUndefined();
    expect(p.steps[2]!.predictedEnd).toEqual({ x: -100, y: -80, z: -1 });
  });

  it("(1b) the same sequence in one step", () => {
    const v = classifyStep(snap({ mpos: { x: -100, y: -80, z: -21 } }), step(["G38.2 Z-30 F100", "G91 G0 Z3", "G90 G53 G0 Z-1"]), CFG);
    expect(v.verdict).toBe("confirm");
    expect(v.categories).toEqual(["probe", "z_up"]);
    expect(v.predictedEnd).toEqual({ x: -100, y: -80, z: -1 });
  });

  it("(2) probe +X at clearance, back off X-2, then XY at clearance: all checked", () => {
    const p = plan({ x: -210, y: -140, z: -1 }, [["G38.2 X20 F100"], ["G91 G0 X-2", "G90"], ["G90 G53 G0 X-190 Y-160"]]);
    expect(p.steps.map((s) => s.verdict)).toEqual(["confirm", "auto", "auto"]);
    expect(p.steps[1]!.categories).toEqual(["xy_at_clearance"]);
    expect(p.steps[1]!.predictedEnd).toBeUndefined();
    expect(p.steps[2]!.categories).toEqual(["xy_at_clearance"]);
    expect(p.steps[2]!.predictedEnd).toEqual({ x: -190, y: -160, z: -1 });
  });

  it("(2b) probe +X below clearance: back-off asks as an XY move below clearance, not as unknown", () => {
    const p = plan({ x: -210, y: -140, z: -63 }, [["G38.2 X20 F100"], ["G91 G0 X-2", "G90"], ["G90 G53 G0 Z-1"], ["G90 G53 G0 X-190 Y-160"]]);
    expect(p.steps.map((s) => s.verdict)).toEqual(["confirm", "confirm", "auto", "auto"]);
    expect(p.steps[1]!.categories).toEqual(["xy_below_clearance"]);
  });

  it("(3) a relative move that leaves travel wherever the probe stopped is blocked", () => {
    // X stops in -390..-370; X-40 ends in -430..-410: outside X -400 at every stop point.
    const x = plan({ x: -390, y: -140, z: -1 }, [["G38.2 X20 F100"], ["G91 G0 X-40"]]);
    expect(x.steps[1]!.verdict).toBe("blocked");
    expect(x.steps[1]!.categories).toContain("out_of_travel");
    expect(x.steps[1]!.reasons.join(" ")).toMatch(/X -410\.0.*earlier probe could have stopped/);
    // Z stops in -51..-21; Z+60 ends in 9..39, above Z 0 at every stop point.
    const z = plan({ x: -100, y: -80, z: -21 }, [["G38.2 Z-30 F100"], ["G91 G0 Z60"]]);
    expect(z.steps[1]!.verdict).toBe("blocked");
    expect(z.steps[1]!.categories).toContain("out_of_travel");
  });

  it("(3b) out of travel for only part of the range: never auto, unknown as before, and the bound ends", () => {
    // X-15 ends in -405..-385: outside X -400 only if the probe touched within 5 mm of its start.
    const x = plan({ x: -390, y: -140, z: -1 }, [["G38.2 X20 F100"], ["G91 G0 X-15"], ["G91 G0 X1"]]);
    expect(x.steps[1]!.verdict).toBe("confirm");
    expect(x.steps[1]!.categories).toContain("uncertain_position");
    expect(x.steps[1]!.categories).not.toContain("out_of_travel");
    expect(x.steps[1]!.reasons.join(" ")).toMatch(/may go past the machine's X limit, depending on where the earlier probe stopped: it may reach machine X -405\.0/);
    expect(x.steps[2]!.categories).toContain("uncertain_position");
    // Z+22 ends in -29..1; Z-10 after a deep probe ends in -151..-31 (out only at the target end).
    for (const [d, back] of [["Z-30", "Z22"], ["Z-120", "Z-10"]]) {
      const z = plan({ x: -100, y: -80, z: -21 }, [[`G38.2 ${d} F100`], [`G91 G0 ${back}`]]);
      expect(z.steps[1]!.verdict, back).toBe("confirm");
      expect(z.steps[1]!.categories, back).toContain("uncertain_position");
    }
    // The probeZ routine from the top of travel: the 2 mm back-off may pass Z max, so it asks (as before),
    // and the G53 retract after it is still auto.
    const top = resolveConfig({ travel: { min: { x: -400, y: -300, z: -150 }, max: { x: 0, y: 0, z: -1 } } });
    const r = plan({ x: -100, y: -80, z: -1 }, [["G38.2 Z-30 F100"], ["G91 G0 Z2", "G90"], ["G90 G53 G0 Z-1"]], top);
    expect(r.steps.map((v) => v.verdict)).toEqual(["confirm", "confirm", "auto"]);
  });

  it("(4) an XY move at a Z that may be below clearance still asks", () => {
    // Z stops in -15..-5; +5 gives -10..0; the X move may then be below clearance.
    const p = plan({ x: -100, y: -80, z: -5 }, [["G38.2 Z-10 F100"], ["G91 G0 Z5"], ["G91 G0 X-5"]]);
    expect(p.steps[1]!.verdict).toBe("auto");
    expect(p.steps[2]!.verdict).toBe("confirm");
    expect(p.steps[2]!.categories).toContain("xy_below_clearance");
    // Even when one end of the range is at clearance.
    const q = plan({ x: -100, y: -80, z: -1 }, [["G38.2 Z-10 F100"], ["G91 G0 X-5"]]);
    expect(q.steps[1]!.verdict).toBe("confirm");
    expect(q.steps[1]!.categories).toContain("xy_below_clearance");
    // A descent with XY after the probe asks for both.
    const d = plan({ x: -100, y: -80, z: -1 }, [["G38.2 Z-10 F100"], ["G91 G0 X-5 Z-2"]]);
    expect(d.steps[1]!.categories).toEqual(expect.arrayContaining(["z_down", "xy_below_clearance"]));
  });

  it("zeroing a WCS at the contact, then a work-Z move, is checked over the range", () => {
    const p = plan({ x: -100, y: -80, z: -21 }, [["G38.2 Z-30 F100"], ["G10 L20 P0 Z0"], ["G90 G0 Z5"], ["G90 G0 Z-5"]]);
    expect(p.steps[2]!.verdict).toBe("auto");
    expect(p.steps[2]!.categories).toEqual(["z_up"]);
    expect(p.steps[2]!.predictedEnd).toBeUndefined();
    expect(p.steps[3]!.categories).toContain("z_down");
  });

  it("fails closed: arcs after a probe are unknown and collapse the bound", () => {
    const p = plan({ x: -100, y: -80, z: -1 }, [["G38.2 X10 F100"], ["G91 G2 X5 Y0 I2.5 J0 F100"], ["G91 G0 X-1"]]);
    expect(p.steps[1]!.categories).toContain("uncertain_position");
    expect(p.steps[2]!.categories).toContain("uncertain_position");
  });

  it("fails closed: a second probe while a bound is active stays unknown", () => {
    const p = plan({ x: -100, y: -80, z: -21 }, [["G38.2 Z-30 F100"], ["G38.2 X10 F100"], ["G91 G0 X-1"]]);
    expect(p.steps[1]!.categories).toContain("uncertain_position");
    expect(p.steps[2]!.categories).toContain("uncertain_position");
  });

  it("fails closed: unknown codes, tool changes and jobs after a probe still lose the position", () => {
    for (const mid of [["M777"], ["M6 T2"], ["play /sd/a.nc"]]) {
      const p = plan({ x: -100, y: -80, z: -21 }, [["G38.2 Z-30 F100"], mid, ["G91 G0 Z2"]]);
      expect(p.steps[2]!.categories, mid[0]).toContain("uncertain_position");
    }
  });

  it("property: the bounded verdict is never looser than at any actual stop point", () => {
    const r = rng(4242);
    const AX = ["X", "Y", "Z"] as const;
    for (let n = 0; n < 600; n++) {
      const start = { x: -20 - r() * 360, y: -20 - r() * 260, z: -1 - (r() < 0.4 ? 0 : r() * 120) };
      const pa = AX[Math.floor(r() * 3)]!;
      const dist = (r() < 0.5 ? -1 : 1) * (1 + r() * 30);
      const probe = `G38.2 ${pa}${dist.toFixed(3)} F100`;
      const axes = AX.filter(() => r() < 0.5);
      if (axes.length === 0) continue;
      const rel = r() < 0.6;
      const words = axes.map((a) => `${a}${(rel ? (r() - 0.5) * 60 : a === "Z" ? -r() * 160 : -r() * 420).toFixed(3)}`).join(" ");
      const follow = rel ? `G91 G0 ${words}` : `G90 G53 G0 ${words}`;
      const bounded = classifyPlan(snap({ mpos: start }), [step([probe]), step([follow])], CFG).steps[1]!;
      for (const s of [0, 0.3, 0.5, 0.8, 1]) {
        const k = pa.toLowerCase() as "x";
        const stop = { ...start, [k]: start[k] + s * dist };
        const v = classifyStep(snap({ mpos: stop }), step([follow]), CFG);
        const info = JSON.stringify({ start, probe, follow, s, v, bounded });
        if (v.verdict === "blocked" && bounded.verdict !== "blocked") {
          // Blocked at some stop points only: asks as an unknown position (the executor re-checks it live).
          expect(bounded.verdict, info).toBe("confirm");
          expect(bounded.categories, info).toContain("uncertain_position");
        } else expect(RANK[bounded.verdict], info).toBeGreaterThanOrEqual(RANK[v.verdict]);
        if (bounded.verdict !== "blocked") {
          for (const c of ["z_down", "xy_below_clearance"] as const) if (v.categories.includes(c)) expect(bounded.categories, info).toContain(c);
        }
      }
    }
  });

  // (5) cornerXY in packages/server/src/routines.ts, with cornerX -200, cornerY -150, topZ -60 (defaults otherwise).
  const corner = (backX: string[], backY: string[]): string[][] => [
    ["M498"], ["G90 G53 G0 Z-1"], ["G90 G53 G0 X-210 Y-140"], ["G90 G53 G0 Z-63"], ["G38.2 X20 F100"], backX, ["G90 G53 G0 Z-1"],
    ["G90 G53 G0 X-190 Y-160"], ["G90 G53 G0 Z-63"], ["G38.2 Y20 F100"], backY, ["G90 G53 G0 Z-1"],
  ];
  // Verdicts before probe bounds (every move after a probe was "uncertain_position" until an absolute move).
  const BEFORE: Verdict[] = ["auto", "auto", "auto", "confirm", "confirm", "confirm", "auto", "confirm", "confirm", "confirm", "confirm", "auto"];
  const START = { x: -50, y: -50, z: -30 };

  it("(5) cornerXY: at least as permissive as before, and the travel between faces is now auto", () => {
    const p = plan(START, corner(["G91 G0 X-2", "G90"], ["G91 G0 Y-2", "G90"]));
    const got = p.steps.map((s) => s.verdict);
    got.forEach((v, i) => expect(RANK[v], `step ${i}`).toBeLessThanOrEqual(RANK[BEFORE[i]!]));
    expect(got).toEqual(["auto", "auto", "auto", "confirm", "confirm", "confirm", "auto", "auto", "confirm", "confirm", "confirm", "auto"]);
    // Back-offs are still asked (they move XY below clearance), but for that reason, not as unknown.
    for (const i of [5, 10]) expect(p.steps[i]!.categories).toEqual(["xy_below_clearance"]);
    expect(p.steps.flatMap((s) => s.categories)).not.toContain("uncertain_position");
  });

  it("(5) cornerXY unsafe variants are never more permissive than before", () => {
    // Back off the wrong way (into the stock): still asks.
    const wrong = plan(START, corner(["G91 G0 X2", "G90"], ["G91 G0 Y2", "G90"]));
    for (const i of [5, 10]) expect(RANK[wrong.steps[i]!.verdict]).toBeGreaterThanOrEqual(RANK.confirm);
    // Skip the retract and travel to the next face at probing depth: still asks.
    const low = plan(START, [...corner(["G91 G0 X-2", "G90"], []).slice(0, 6), ["G90 G53 G0 X-190 Y-160"]]);
    expect(low.steps[6]!.verdict).toBe("confirm");
    expect(low.steps[6]!.categories).toContain("xy_below_clearance");
    // A back-off past the travel limit: was a confirm, now blocked.
    const far = plan(START, corner(["G91 G0 X-300", "G90"], ["G91 G0 Y-2", "G90"]));
    expect(far.steps[5]!.verdict).toBe("blocked");
    // Every step of every variant: never auto where the old classifier asked, except retract-then-travel at clearance.
    for (const v of [wrong, far]) {
      v.steps.forEach((s, i) => {
        if (i !== 7) expect(RANK[s.verdict], `step ${i}`).toBeGreaterThanOrEqual(RANK[BEFORE[i]!]);
      });
    }
  });
});

describe("probe direction (G38 words are a distance from where the probe is)", () => {
  const at = snap({ mpos: { x: -100, y: -80, z: -23.5 } });
  it("the 2026-12-03 step: a target written as a distance probes up while the step says down: refused", () => {
    const s: StepInput = {
      description: "Probe straight down slowly (1 mm/s), at most 10 mm (to machine Z -34), onto the bar top.",
      gcode: ["G90 G54 G38.2 Z11.514 F60"],
      confirmPrompt: "Probe down up to 10 mm onto the bar top?",
    };
    const v = classifyStep(at, s, cfg());
    expect(v.verdict).toBe("blocked");
    expect(v.categories).toContain("direction_mismatch");
    expect(v.reasons.join(" ")).toMatch(/probes UP 11\.514 mm \(\+Z\), but the step doesn't say it goes up \(it says down\)\. On the Z1, G38 axis words are a distance/);
  });
  it("down with the right sign is a normal confirm, and the prompt shows the machine Z it runs between", () => {
    const v = classifyStep(at, { description: "Probe down up to 10 mm onto the bar top", gcode: ["G38.2 Z-10 F60"] }, cfg());
    expect(v.verdict).toBe("confirm");
    expect(v.reasons).toContain("Probes down up to 10 mm at 60 mm/min (machine Z -23.5 → -33.5)");
  });
  it("up only when the step says so; 'up to', 'set up' and 'back up' don't count", () => {
    expect(classifyStep(at, step(["G38.2 Z5 F60"], "Probe up to the underside of the clamp"), cfg()).verdict).toBe("confirm");
    expect(classifyStep(at, step(["G38.2 Z5 F60"], "Probe upward to the fixture"), cfg()).verdict).toBe("confirm");
    for (const d of ["Probe up to 5 mm", "Probe the set up block", "Back up and probe"]) expect(classifyStep(at, step(["G38.2 Z5 F60"], d), cfg()).verdict).toBe("blocked");
    expect(classifyStep(at, step(["G38.2 Z-5 F60"], "Probe upward to the fixture"), cfg()).categories).toContain("direction_mismatch");
  });
  it("an explicit ±X / ±Y in the words must match the sign", () => {
    expect(classifyStep(at, step(["G38.2 X8 F60"], "Probe +X up to 8 mm"), cfg()).verdict).toBe("confirm");
    expect(classifyStep(at, step(["G38.2 X8 F60"], "Probe −X up to 8 mm"), cfg()).categories).toContain("direction_mismatch");
    expect(classifyStep(at, step(["G38.2 Y-8 F60"], "Probe +Y to the front face"), cfg()).categories).toContain("direction_mismatch");
    expect(classifyStep(at, step(["G38.2 Y-8 F60"], "Probe toward the front face"), cfg()).verdict).toBe("confirm");
  });
});

// ---------------------------------------------------------------- known surfaces ("drop fast, then probe slow")

describe("known surfaces", () => {
  const T0 = Date.UTC(2026, 11, 3, 18, 31);
  const top = (over: Partial<KnownSurface> = {}): KnownSurface => ({ point: { x: -100.5, y: -80, z: -40 }, normal: "+z", tool: 9999, tlo: 0, at: T0 - 60_000, ...over });
  const at = (over: Partial<SafetySnapshot> = {}) => snap({ mpos: { x: -100, y: -80, z: -1 }, time: T0, surfaces: [top()], ...over });
  const down = (gcode: string[], s = at(), c = cfg()) => classifyStep(s, step(gcode, "Rapid down toward the stock"), c);

  it("fast down to 3 mm above a fresh top: runs without asking, and says why", () => {
    const v = down(["G53 G0 Z-37"]);
    expect(v.verdict).toBe("auto");
    expect(v.categories).toContain("z_down");
    expect(v.reasons.join(" ")).toMatch(/Lowers the head 36 mm, .*; safe: it stays 3\.0 mm above the top measured \d\d:\d\d \(machine Z -40\.0\)/);
    expect(v.predictedEnd).toEqual({ x: -100, y: -80, z: -37 });
  });
  it("relative, work-coordinate and G1 descents use the same position modelling", () => {
    expect(down(["G91 G0 Z-36", "G90"]).verdict).toBe("auto");
    expect(down(["G54 G0 Z43"]).verdict).toBe("auto"); // G54 Z offset -80: work 43 = machine -37
    expect(down(["G53 G1 Z-37 F500"]).verdict).toBe("auto");
  });
  it("closer than surfaceClearance asks", () => {
    expect(down(["G53 G0 Z-38.5"]).verdict).toBe("confirm");
    expect(down(["G53 G0 Z-38.5"], at(), cfg({ surfaceClearance: 1 })).verdict).toBe("auto");
  });
  it("a top 31 minutes old is forgotten", () => {
    expect(down(["G53 G0 Z-37"], at({ surfaces: [top({ at: T0 - 31 * 60_000 })] })).verdict).toBe("confirm");
  });
  it("during an alarm, or after an unlock or a homing in the same step, asks", () => {
    expect(down(["G53 G0 Z-37"], at({ state: "Alarm" })).verdict).toBe("confirm");
    expect(down(["$X", "G53 G0 Z-37"]).categories).toContain("z_down");
    const v = classifyStep(at(), step(["$X", "G53 G0 Z-37"]), cfg());
    expect(v.reasons.some((r) => /safe:/.test(r))).toBe(false);
    expect(classifyPlan(at(), [step(["$H"]), step(["G53 G0 X-100 Y-80"]), step(["G53 G0 Z-37"])], cfg()).steps[2]!.verdict).toBe("confirm");
  });
  it("an end 5 mm away in XY asks", () => {
    expect(down(["G53 G0 Z-37"], at({ surfaces: [top({ point: { x: -105, y: -80, z: -40 } })] })).verdict).toBe("confirm");
  });
  it("a diagonal descent from outside the radius asks; a small XY move inside it doesn't", () => {
    expect(down(["G53 G0 X-100 Y-80 Z-37"], at({ mpos: { x: -120, y: -80, z: -1 } })).verdict).toBe("confirm");
    expect(down(["G53 G0 X-102 Y-81 Z-37"]).verdict).toBe("auto");
  });
  it("a taller touch near the path governs", () => {
    const s = at({ surfaces: [top(), top({ point: { x: -98, y: -79, z: -36 }, at: T0 - 120_000 })] });
    expect(down(["G53 G0 Z-37"], s).verdict).toBe("confirm");
    expect(down(["G53 G0 Z-33"], s).reasons.join(" ")).toMatch(/3\.0 mm above the top measured .*\(machine Z -36\.0\)/);
  });
  it("another tool, another TLO, the knob off, or the spindle on: asks", () => {
    expect(down(["G53 G0 Z-37"], at({ tool: 3, probe: { registered: false, alive: undefined } })).verdict).toBe("confirm");
    expect(down(["G53 G0 Z-37"], at({ toolOffsetZ: 1.2 })).verdict).toBe("confirm");
    expect(down(["G53 G0 Z-37"], at(), cfg({ useKnownSurfaces: false })).verdict).toBe("confirm");
    expect(down(["M3 S8000", "G53 G1 Z-37 F300"]).categories).toEqual(expect.arrayContaining(["spindle", "z_down"]));
    expect(down(["M3 S8000", "G53 G1 Z-37 F300"]).reasons.some((r) => /safe:/.test(r))).toBe(false);
  });
  it("a tool change, measure or unlock on the same line, or an earlier line of the step, forgets it for the moves after", () => {
    const safe = (g: string[], s = at()) => classifyStep(s, step(g), cfg()).reasons.some((r) => /safe:/.test(r));
    expect(safe(["G53 G0 Z-37"])).toBe(true);
    expect(safe(["T9999 M6 G53 G0 Z-37"])).toBe(false);
    expect(safe(["M491 G53 G1 Z-37 F300"])).toBe(false);
    expect(safe(["M491", "G53 G0 Z-37"])).toBe(false);
    expect(safe(["M6 T9999", "G53 G0 Z-37"])).toBe(false);
    const rs = snap({ mpos: { x: -100, y: -100, z: -1 }, rotary: { axisZ: -60, stockRadius: 10, from: "G55 work origin" } });
    expect(classifyStep(rs, step(["G0 A90"]), cfg()).verdict).toBe("auto");
    expect(classifyStep(rs, step(["M6 T2 G0 A90"]), cfg()).categories).not.toContain("a_rotation");
    expect(classifyStep(rs, step(["M491", "G0 A90"]), cfg()).categories).not.toContain("a_rotation");
  });
  it("a tool change earlier in the plan forgets the surface for the rest of it", () => {
    const p = classifyPlan(at(), [step(["M6 T9999"]), step(["G53 G0 Z-37"])], cfg());
    expect(p.steps[1]!.verdict).toBe("confirm");
  });
  it("out of travel stays blocked", () => {
    const s = at({ surfaces: [top({ point: { x: -100, y: -80, z: -145 } })] });
    expect(down(["G53 G0 Z-160"], s).verdict).toBe("blocked");
  });

  describe("probing toward a known top", () => {
    const low = (over: Partial<SafetySnapshot> = {}) => at({ mpos: { x: -100, y: -80, z: -37 }, ...over });
    const probe = (g: string, s = low(), c = cfg()) => classifyStep(s, step([g], "Probe down slowly onto the stock"), c);
    it("ending 2 mm past the top: no probe confirm, still a probe step", () => {
      const v = probe("G38.2 Z-5 F100");
      expect(v.verdict).toBe("auto");
      expect(v.categories).toContain("probe");
      expect(v.reasons.join(" ")).toMatch(/Probes down up to 5 mm at 100 mm\/min \(machine Z -37\.0 → -42\.0\); safe: ends 2\.0 mm past the top measured \d\d:\d\d \(machine Z -40\.0\), within the 3 mm overtravel/);
      expect(v.predictedEnd).toBeUndefined();
    });
    it("ending 6 mm past asks", () => expect(probe("G38.2 Z-9 F100").verdict).toBe("confirm"));
    it("the probe gates still apply", () => {
      expect(probe("G38.2 Z-5 F100", low({ probe: { registered: true, alive: false } })).verdict).toBe("blocked");
      expect(classifyStep(low(), step(["G38.2 Z5 F100"], "Probe down onto the stock"), cfg()).verdict).toBe("blocked");
    });
    it("a side probe, a probe from below the top, or a stale top asks", () => {
      expect(probe("G38.2 X-5 F100").verdict).toBe("confirm");
      expect(probe("G38.2 Z-2 F100", low({ mpos: { x: -100, y: -80, z: -41 } })).verdict).toBe("confirm");
      expect(probe("G38.2 Z-5 F100", low({ surfaces: [top({ at: T0 - 31 * 60_000 })] })).verdict).toBe("confirm");
    });
  });
});

// ---------------------------------------------------------------- A axis

describe("A-axis rotation", () => {
  const ROT = { axisZ: -60, stockRadius: 10, from: "G55 work origin" };
  const rot = (z: number, over: Partial<SafetySnapshot> = {}) => snap({ mpos: { x: -100, y: -100, z }, rotary: ROT, ...over });
  const turn = (s: SafetySnapshot, c = cfg({ rotaryMinRadius: 0 }), g = "G0 A90") => classifyStep(s, step([g]), c);

  it("tip 30 mm above the axis with a 10 mm stock radius: runs without asking", () => {
    const v = turn(rot(-30));
    expect(v.verdict).toBe("auto");
    expect(v.categories).toEqual(["a_rotation"]);
    expect(v.reasons[0]).toMatch(/rotates the A axis \(0\.0° → 90\.0°\); safe: the tool tip stays 30\.0 mm above the A axis \(G55 work origin\), more than 10 mm turning radius \(the stock\) \+ 5 mm/);
  });
  it("tip 5 mm above asks", () => {
    const v = turn(rot(-55));
    expect(v.verdict).toBe("confirm");
    expect(v.reasons[0]).toMatch(/tool tip 5\.0 mm above the A axis/);
  });
  it("unknown stock or axis asks", () => expect(turn(snap({ mpos: { x: -100, y: -100, z: -30 } })).verdict).toBe("confirm"));
  it("by default the chuck allowance (30 mm) counts even for a thin bar", () => {
    expect(turn(rot(-30), cfg()).verdict).toBe("confirm");
    expect(turn(rot(-20), cfg()).verdict).toBe("auto");
  });
  it("A past 360° is fine (absolute degrees accumulate)", () => expect(turn(rot(-30), undefined, "G0 A720").verdict).toBe("auto"));
  it("with XYZ: the A part is judged on the lowest tip Z, the XYZ part on its own", () => {
    expect(turn(rot(-30), undefined, "G53 G0 Z-1 A90").verdict).toBe("auto");
    expect(turn(rot(-30), undefined, "G53 G0 Z-50 A90").verdict).toBe("confirm");
  });
  it("unknown position, spindle on, or after a tool change in the plan: asks", () => {
    expect(turn(rot(-30, { mpos: undefined })).verdict).toBe("confirm");
    expect(classifyStep(rot(-30), step(["M3 S5000", "G0 A90"]), cfg({ rotaryMinRadius: 0 })).reasons.join(" ")).toMatch(/with the spindle on/);
    expect(classifyPlan(rot(-30), [step(["M6 T2"]), step(["G0 A90"])], cfg({ rotaryMinRadius: 0 })).steps[1]!.verdict).toBe("confirm");
  });
});

describe("auto-leveling (M495 grid, buffer, M370, G32)", () => {
  const LEVEL = "M495 X0 Y0 A80 B60 I5 J5 H5 P1";
  const PLAY = "play /sd/gcodes/a.nc";
  const one = (lines: string[], over: Partial<SafetySnapshot> = {}) => classifyStep(snap(over), step(lines), CFG);

  it("M495 with a grid asks, as probing, and names the grid", () => {
    const v = one([LEVEL]);
    expect(v.verdict).toBe("confirm");
    expect(v.categories).toContain("probe");
    expect(v.categories).not.toContain("unknown");
    expect(v.reasons.join(" ")).toMatch(/5 x 5 grid over 80 x 60 mm from X0 Y0/);
  });

  it("M495 levels with a cutter in: the macro changes to the probe itself", () => {
    const v = one([LEVEL], { tool: 3, probe: { registered: false, alive: undefined } });
    expect(v.verdict).toBe("confirm");
    expect(v.categories).not.toContain("probe_not_ready");
  });

  it("a plain M495 (no grid) still needs a registered probe", () => {
    expect(one(["M495 X0 Y0 O0 F0"], { tool: 3, probe: { registered: false, alive: undefined } }).verdict).toBe("blocked");
  });

  it("M495 O also writes the Z zero", () => {
    expect(one(["M495 X0 Y0 O0 F0 A80 B60 I5 J5 H5"]).categories).toContain("offset_write");
  });

  it("buffer + play: leveling queued for the file, not a raw command", () => {
    const v = one([`buffer ${LEVEL}`, PLAY]);
    expect(v.verdict).toBe("confirm");
    expect(v.categories).toEqual(expect.arrayContaining(["probe", "job_start"]));
    expect(v.categories).not.toContain("raw");
    expect(v.reasons.join(" ")).toMatch(/Queued for the next file/);
    expect(v.reasons.join(" ")).toMatch(/after the queued auto-leveling/);
  });

  it("buffered leveling while not homed is blocked", () => {
    expect(one([`buffer ${LEVEL}`, PLAY], { homed: false }).categories).toContain("unhomed_motion");
  });

  it("another buffered line is a raw command", () => {
    expect(one(["buffer M3 S10000"]).categories).toContain("raw");
  });

  it("playing a file while an old grid is on says so", () => {
    const v = one([PLAY], { leveling: { maxDelta: 0.21 } });
    expect(v.reasons.join(" ")).toMatch(/earlier grid is still on \(its range 0\.21 mm\)/);
  });

  it("no stale-grid note after M370, a new grid, or with leveling off", () => {
    for (const [lines, over] of [
      [["M370", PLAY], { leveling: { maxDelta: 0.2 } }],
      [[`buffer ${LEVEL}`, PLAY], { leveling: { maxDelta: 0.2 } }],
      [[PLAY], {}],
    ] as const) {
      expect(one([...lines], over).reasons.join(" ")).not.toMatch(/earlier grid/);
    }
  });

  it("level now, then play in a later step: no stale-grid note", () => {
    const plan = classifyPlan(snap({ leveling: { maxDelta: 0.2 } }), [step([LEVEL]), step([PLAY])], CFG);
    expect(plan.steps[1]!.reasons.join(" ")).not.toMatch(/earlier grid/);
  });

  it("M370 runs without asking and isn't unknown", () => {
    const v = one(["M370"]);
    expect(v.verdict).toBe("auto");
    expect(v.categories).not.toContain("unknown");
  });

  it("G32 is grid probing, not an unknown code", () => {
    const v = one(["G32 R1 X0 Y0 A10 B10 I3 J3 H5"]);
    expect(v.categories).toContain("probe");
    expect(v.categories).not.toContain("unknown");
  });

  it("M375.1 (print the grid) is a read", () => {
    expect(one(["M375.1"]).verdict).toBe("auto");
  });
});

describe("dust, air and probe laser modes", () => {
  const one = (lines: string[], over: Partial<SafetySnapshot> = {}) => classifyStep(snap(over), step(lines), CFG);
  for (const l of ["M331", "M332", "M331.1 S60", "M332.1", "M331.2", "M332.2", "M851", "M852", "M494.1", "M494.2", "M494"]) {
    it(`${l} runs without asking`, () => {
      const v = one([l]);
      expect(v.verdict, JSON.stringify(v)).toBe("auto");
      expect(v.categories).not.toContain("unknown");
    });
  }
  it("M331.1's S doesn't count as a spindle speed", () => {
    expect(one(["M331.1 S60", "M3"]).reasons.join(" ")).toMatch(/no speed set/);
  });
  it("M486.1 (clean the bed) moves: asks, and is blocked unhomed", () => {
    expect(one(["M486.1"]).verdict).toBe("confirm");
    expect(one(["M486.1"], { homed: false }).categories).toContain("unhomed_motion");
  });
});

describe("a file that lowers Z before moving over the work", () => {
  const one = (lines: string[], over: Partial<SafetySnapshot> = {}) => classifyStep(snap(over), step(lines), CFG);
  it("play asks with the file's line when the snapshot knows it plunges", () => {
    const v = one(["play /sd/gcodes/mask.nc"], { fileEntries: { "/sd/gcodes/mask.nc": "Line 9 (G0 Z5.000) lowers Z right after a tool change" } });
    expect(v.verdict).toBe("confirm");
    expect(v.reasons.join(" ")).toMatch(/Line 9 \(G0 Z5.000\) lowers Z right after a tool change\. Move it there first/);
    expect(one(["play /sd/gcodes/other.nc"], { fileEntries: { "/sd/gcodes/mask.nc": "x" } }).reasons.join(" ")).not.toMatch(/Move it there first/);
  });
});

describe("plain wording: direction, frame, offset changes", () => {
  const reasons = (lines: string[], s: Partial<SafetySnapshot> = {}): string => classifyStep(snap(s), step(lines), CFG).reasons.join(" | ");

  it("names the direction of an XY move in words (+X right, +Y toward the back)", () => {
    expect(reasons(["G91 G0 X6"], LOW)).toMatch(/^Moves 6 mm right \(\+X\) below the safe travel height/);
    expect(reasons(["G91 G0 Y-2.5"], LOW)).toMatch(/^Moves 2\.5 mm toward the front \(-Y\)/);
    expect(reasons(["G91 G0 X-3 Y4"], LOW)).toMatch(/^Moves 3 mm left \(-X\) and 4 mm toward the back \(\+Y\)/);
  });

  it("says which frame each Z is in", () => {
    // Will's case: a 6 mm XY move with the head low. Both the machine Z and the work Z show.
    expect(reasons(["G91 G0 X6"], { mpos: { x: -150, y: -100, z: -75 } })).toBe(
      "Moves 6 mm right (+X) below the safe travel height, with the head at machine Z -75.0 (work Z 5.0, G54); safe travel is machine Z -1.0 or higher",
    );
    expect(reasons(["G53 G0 X-100 Y-80"])).toBe("Moves 99 mm left (-X) and 79 mm toward the front (-Y) at safe travel height (machine Z -1.0), to machine X -100.0 Y -80.0 (work X 100.0 Y 70.0, G54)");
    expect(reasons(["G53 G0 Z-1"], LOW)).toBe("Raises the head 59 mm, from machine Z -60.0 to -1.0 (work Z 79.0, G54)");
  });

  it("leaves the work frame out when the offset isn't known", () => {
    expect(reasons(["G91 G0 Z-20"], { wcsOffsets: {} as SafetySnapshot["wcsOffsets"] })).toBe("Lowers the head 20 mm, from machine Z -1.0 to -21.0");
  });

  it("an offset write says it moves the work origin, not the head", () => {
    // At machine Z -60 with G54 Z at -80, G10 L20 P1 Z0 moves G54's Z0 up 20 mm.
    expect(reasons(["G10 L20 P1 Z0"], LOW)).toBe(
      "Sets work origin 1 (G54) so the current position reads Z 0 (Z0 moves 20 mm higher, from machine Z -80.0 to -60.0); the head doesn't move",
    );
    expect(reasons(["G10 L20 P0 X0 Y5"], LOW)).toBe(
      "Sets work origin 1 (G54) so the current position reads X 0 Y 5 (X0 moves 50 mm right, from machine X -200.0 to -150.0; Y0 moves 45 mm toward the back, from machine Y -150.0 to -105.0); the head doesn't move",
    );
    expect(reasons(["G92 Z2"], LOW)).toMatch(/^Shifts work origin 1 \(G54\) with G92 \(temporary\) so the current position reads Z 2 \(Z0 moves 18 mm higher.*the head doesn't move$/);
    expect(reasons(["G28.1"])).toMatch(/^Stores the current position as the G28 return point.*the head doesn't move$/);
  });

  it("an offset set after a probe says it lands where the probe touched", () => {
    const plan = classifyPlan(snap({ mpos: { x: -100, y: -80, z: -20 } }), [step(["G91 G38.2 Z-10 F100"], "probe down"), step(["G10 L20 P0 Z0"])], CFG);
    expect(plan.steps[1]!.reasons.join(" ")).toBe("Sets work origin 1 (G54) so the current position reads Z 0 (Z0 moves to where the probe touched); the head doesn't move");
  });

  it("an unknown position says what isn't known, in words", () => {
    expect(reasons(["G0 X2"], { mpos: undefined })).toMatch(/^Can't check `G0 X2`: the machine's X, Y and Z position isn't known here/);
  });

  it("out of travel names the machine frame and the limit", () => {
    expect(reasons(["G53 G0 X-450"])).toMatch(/^`G53 G0 X-450` would go past the machine's X limit: it ends at machine X -450\.0, but X travel is -400 to 0 \(machine\)/);
  });
});
