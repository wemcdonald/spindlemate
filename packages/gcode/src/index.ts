/**
 * @spindlemate/gcode: pure G-code interpreter for the Makera Z1 (Smoothieware grbl_mode, output always mm).
 *
 * - parseLine(): tokenize one line (comments, N, *checksum, $-commands, console/shell lines).
 * - Interpreter: modal state machine; step(line) -> { moves, events, warnings, unsupported, error, state }.
 * - run(text): whole file -> moves, bounds, time estimate, tools, WCS, spindle max, errors.
 * - estimateTime(): run time under a machine's motion limits (acceleration, corner speeds, lookahead).
 * - toPolyline(moves): typed arrays for a three.js preview.
 *
 * Fail-closed contract: nothing throws on input. Unknown codes/words produce `unsupported` warnings,
 * malformed input produces `error` warnings, and moves whose real path may differ from the prediction
 * carry `uncertain: true` (probes, G28/G30, canned cycles, anything after a tool change or unknown code
 * until an absolute move re-establishes the position). State tracks per-axis uncertainty.
 *
 * Firmware assumptions (Smoothieware grbl_mode / Carvera fork; verify on hardware):
 * - `$J` axis words are incremental unless G90 (absolute work) or G53 (absolute machine) is in the jog line;
 *   G20/G21 in the line apply to the jog only; F is the jog feed; modal state is untouched.
 * - G28/G30 (default 'smoothie'): `G53 G0` to the stored X/Y only, Z unchanged, axis words ignored
 *   (flagged unsupported). Option g28Mode 'grbl' predicts intermediate point then all axes. Always uncertain.
 * - $H / G28.2: Z homes first, then X/Y; home = MPos {-1,-1,-1} (Z1 soft max), A unchanged. Configurable.
 * - G38.2-.5 run immediately and do not replace the modal motion mode; axis words are a relative delta
 *   regardless of G90/G91 (Z1 ZProbe.cpp probe_XYZ); endpoint = start + delta (worst case).
 * - G53 in G91 is treated as absolute machine coords but flagged unsupported + uncertain.
 * - G4 P is seconds. M6 on the Z1 measures tool length, so position and Z tool offset become uncertain.
 * - M2/M30 reset G90/G17/G54/M5/M9 and end run(); G92 survives.
 */
export { parseLine, parseWords, type ParsedLine, type Word } from "./parse.js";
export { Interpreter } from "./interpreter.js";
export { entryPlunges, entryPlungeText, type EntryPlunge } from "./entry.js";
export { run, summarize, toPolyline, MOVE_KIND_INDEX, type RunResult, type Polyline } from "./run.js";
export { estimateTime, simpleLimits, timeCurve, type MotionLimits, type TimeEstimate } from "./timing.js";
export * from "./types.js";
