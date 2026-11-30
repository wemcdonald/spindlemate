import { parseLine, parseWords, type Word } from "./parse.js";
import {
  ALL_AXES,
  AXES,
  AXIS_BIT,
  WCS_NAMES,
  XYZ,
  type GEvent,
  type InitialState,
  type InterpreterOptions,
  type MachineState,
  type MotionMode,
  type Move,
  type MoveKind,
  type StepResult,
  type Vec4,
  type Warning,
  type WcsName,
} from "./types.js";

const ZERO: Vec4 = Object.freeze({ x: 0, y: 0, z: 0, a: 0 });
const v4 = (x: number, y: number, z: number, a: number): Vec4 => ({ x, y, z, a });
const fill = (p: Partial<Vec4> | undefined, base: Vec4 = ZERO): Vec4 =>
  v4(p?.x ?? base.x, p?.y ?? base.y, p?.z ?? base.z, p?.a ?? base.a);
const add3 = (a: Vec4, b: Vec4, c: Vec4): Vec4 => v4(a.x + b.x + c.x, a.y + b.y + c.y, a.z + b.z + c.z, a.a + b.a + c.a);

// letter indexes
const L = (ch: string): number => ch.charCodeAt(0) - 65;
const IX = L("X"), IY = L("Y"), IZ = L("Z"), IA = L("A");
const II = L("I"), IJ = L("J"), IK = L("K"), IR = L("R"), IF = L("F"), IS = L("S"), IT = L("T");
const IP = L("P"), IQ = L("Q"), IL = L("L");
const AXIS_LETTER_IDX: Record<(typeof AXES)[number], number> = { x: IX, y: IY, z: IZ, a: IA };
const SUPPORTED_LETTERS = new Set(["A", "F", "G", "I", "J", "K", "L", "M", "P", "Q", "R", "S", "T", "X", "Y", "Z"]);

/** G code (value*10) -> modal group. */
const G_GROUP = new Map<number, string>();
for (const c of [0, 10, 20, 30, 382, 383, 384, 385, 800, 810, 820, 830]) G_GROUP.set(c, "motion");
for (const c of [170, 180, 190]) G_GROUP.set(c, "plane");
for (const c of [200, 210]) G_GROUP.set(c, "units");
for (const c of [900, 910]) G_GROUP.set(c, "distance");
for (const c of [911]) G_GROUP.set(c, "arcDistance");
for (const c of [540, 550, 560, 570, 580, 590]) G_GROUP.set(c, "wcs");
for (const c of [40, 100, 280, 281, 282, 300, 301, 920, 921]) G_GROUP.set(c, "nonmodal");
G_GROUP.set(530, "g53");
G_GROUP.set(400, "cutter");
G_GROUP.set(490, "tlo");
for (const c of [610, 640]) G_GROUP.set(c, "path");
G_GROUP.set(940, "feedMode");
for (const c of [980, 990]) G_GROUP.set(c, "retract");

/** M code (value*10) -> group. */
const M_GROUP = new Map<number, string>([
  [0, "stop"], [10, "stop"], [20, "stop"], [300, "stop"],
  [30, "spindle"], [40, "spindle"], [50, "spindle"],
  [60, "toolChange"],
  [70, "coolant"], [80, "coolant"], [90, "coolant"],
]);
/** Recognised M codes with no motion or geometry effect: still flagged unsupported, but do not taint state. */
const BENIGN_M = new Set([1050, 1140, 1150, 1170, 1180, 1190, 2200, 2210, 4000, 5000, 5010, 5030]);

const fmtCode = (letter: string, c: number): string => `${letter}${c % 10 === 0 ? c / 10 : (c / 10).toFixed(1)}`;

interface Ctx {
  line: number;
  moves: Move[];
  events: GEvent[];
  warnings: Warning[];
  /** All moves on this line are uncertain (unsupported word, ambiguous semantics). */
  forceUncertain: boolean;
}

interface Target {
  to: Vec4;
  unc: number;
}

/**
 * Modal G-code interpreter predicting machine-coordinate motion for a Makera Z1 (Smoothieware,
 * grbl_mode). Never throws on input; anything it does not understand is reported as an
 * `unsupported` or `error` warning so a classifier can fail closed.
 */
export class Interpreter {
  private s: MachineState;
  private readonly rapidRate: number;
  readonly defaultFeed: number;
  private readonly home: { x: number; y: number; z: number; a?: number };
  private readonly arcTol: number;
  private readonly maxArcSeg: number;
  private readonly g28Mode: "smoothie" | "grbl";
  private readonly toolChangeUncertain: boolean;
  private lineCounter = 0;
  private offCache: Vec4 | null = null;

  constructor(init: InitialState = {}, opts: InterpreterOptions = {}) {
    this.rapidRate = opts.rapidRate ?? 3000;
    this.defaultFeed = opts.defaultFeed ?? 1000;
    this.home = opts.homePosition ?? { x: -1, y: -1, z: -1 };
    this.arcTol = opts.arcTolerance ?? 0.01;
    this.maxArcSeg = opts.maxArcSegments ?? 2000;
    this.g28Mode = opts.g28Mode ?? "smoothie";
    this.toolChangeUncertain = opts.toolChangeUncertain ?? true;
    const wcsOffsets = {} as Record<WcsName, Vec4>;
    const wcsUnc = {} as Record<WcsName, number>;
    for (const w of WCS_NAMES) {
      wcsOffsets[w] = fill(init.wcsOffsets?.[w]);
      wcsUnc[w] = 0;
    }
    this.s = {
      mpos: fill(init.mpos),
      wcsOffsets,
      activeWcs: init.activeWcs ?? "G54",
      g92Offset: fill(init.g92Offset),
      toolOffset: fill(init.toolOffset),
      units: init.units ?? "mm",
      distance: init.distance ?? "absolute",
      plane: init.plane ?? "XY",
      motion: init.motion === undefined ? "G0" : init.motion,
      feed: init.feed ?? 0,
      spindle: init.spindle ?? "off",
      spindleSpeed: init.spindleSpeed ?? 0,
      tool: init.tool ?? null,
      nextTool: null,
      coolant: { mist: false, flood: false },
      retract: "initial",
      cycle: { r: null, z: null, q: null, p: null },
      homed: init.homed ?? true,
      storedPositions: {
        g28: fill(init.storedPositions?.g28),
        g30: fill(init.storedPositions?.g30),
        known: { g28: init.storedPositions?.g28 !== undefined, g30: init.storedPositions?.g30 !== undefined },
      },
      uncertain: { position: init.uncertainPosition ?? 0, wcs: wcsUnc, g92: 0, toolOffset: 0 },
      tainted: false,
      programEnded: false,
    };
  }

  get rapid(): number {
    return this.rapidRate;
  }

  /** Live state (do not mutate). Use snapshot() for a copy. */
  get state(): Readonly<MachineState> {
    return this.s;
  }

  snapshot(): MachineState {
    const s = this.s;
    return {
      ...s,
      wcsOffsets: { ...s.wcsOffsets },
      coolant: { ...s.coolant },
      cycle: { ...s.cycle },
      storedPositions: { ...s.storedPositions, known: { ...s.storedPositions.known } },
      uncertain: { ...s.uncertain, wcs: { ...s.uncertain.wcs } },
    };
  }

  /** Work position for the current mpos in the active WCS. */
  wpos(): Vec4 {
    const o = this.offset();
    const m = this.s.mpos;
    return v4(m.x - o.x, m.y - o.y, m.z - o.z, m.a - o.a);
  }

  /** Interpret one line (interactive use). Returns a state snapshot. */
  step(line: string): StepResult {
    const ctx: Ctx = { line: ++this.lineCounter, moves: [], events: [], warnings: [], forceUncertain: false };
    this.execLine(line, ctx);
    let unsupported = false;
    let error: string | undefined;
    for (const w of ctx.warnings) {
      if (w.unsupported) unsupported = true;
      if (w.error && error === undefined) error = w.message;
    }
    if (error !== undefined) unsupported = true;
    return { line: ctx.line, moves: ctx.moves, events: ctx.events, warnings: ctx.warnings, unsupported, error, state: this.snapshot() };
  }

  /** Low-level: interpret a line appending into shared arrays (used by run()). */
  exec(line: string, lineNo: number, moves: Move[], events: GEvent[], warnings: Warning[]): void {
    this.lineCounter = lineNo;
    this.execLine(line, { line: lineNo, moves, events, warnings, forceUncertain: false });
  }

  // ---------------------------------------------------------------- internals

  private warn(ctx: Ctx, message: string, kind?: "unsupported" | "error"): void {
    const w: Warning = { line: ctx.line, message };
    if (kind === "unsupported") w.unsupported = true;
    if (kind === "error") {
      w.error = true;
      w.unsupported = true;
    }
    ctx.warnings.push(w);
  }

  private offset(): Vec4 {
    if (this.offCache === null) {
      const s = this.s;
      this.offCache = add3(s.wcsOffsets[s.activeWcs], s.g92Offset, s.toolOffset);
    }
    return this.offCache;
  }

  private offsetUnc(): number {
    const u = this.s.uncertain;
    return u.wcs[this.s.activeWcs] | u.g92 | u.toolOffset;
  }

  private invalidateOffset(): void {
    this.offCache = null;
  }

  private emit(ctx: Ctx, kind: MoveKind, to: Vec4, toUnc: number, feed: number | null, extra?: Partial<Move>): Move {
    const from = this.s.mpos;
    const m: Move = { kind, from, to, feed, line: ctx.line, offset: this.offset() };
    if (ctx.forceUncertain || this.s.uncertain.position !== 0 || toUnc !== 0) m.uncertain = true;
    if (extra) Object.assign(m, extra);
    ctx.moves.push(m);
    this.s.mpos = to;
    this.s.uncertain.position = toUnc;
    return m;
  }

  private execLine(line: string, ctx: Ctx): void {
    const p = parseLine(line);
    switch (p.kind) {
      case "empty":
        return;
      case "error":
        this.warn(ctx, p.message, "error");
        return;
      case "shell":
        ctx.events.push({ type: "shell", line: ctx.line, command: p.command, args: p.args });
        this.warn(ctx, `console command '${p.command}' is not interpreted`, "unsupported");
        return;
      case "dollar":
        this.dollar(p.command, p.args, ctx);
        return;
      case "gcode":
        this.gcode(p.words, ctx);
        return;
    }
  }

  private dollar(cmd: string, args: string, ctx: Ctx): void {
    switch (cmd) {
      case "H":
        if (args !== "") this.warn(ctx, `$H arguments '${args}' ignored`, "unsupported");
        this.doHome(ctx);
        return;
      case "J":
        this.jog(args, ctx);
        return;
      case "X":
        ctx.events.push({ type: "unlock", line: ctx.line });
        return;
      case "G":
      case "#":
      case "$":
      case "I":
      case "N":
      case "":
        if (args === "") {
          ctx.events.push({ type: "query", line: ctx.line, command: `$${cmd}` });
          return;
        }
    }
    this.warn(ctx, `unsupported $ command '$${cmd}${args ? " " + args : ""}'`, "unsupported");
  }

  private doHome(ctx: Ctx): void {
    const h = this.home;
    const cur = this.s.mpos;
    const unc = !this.s.homed || this.s.uncertain.position !== 0;
    const extra: Partial<Move> = unc ? { uncertain: true } : {};
    ctx.events.push({ type: "homing", line: ctx.line });
    // Z homes first, then X/Y.
    const zUp = v4(cur.x, cur.y, h.z, cur.a);
    this.emit(ctx, "home", zUp, this.s.uncertain.position & ~AXIS_BIT.z, null, extra);
    const aUnc = h.a === undefined ? this.s.uncertain.position & AXIS_BIT.a : 0;
    this.emit(ctx, "home", v4(h.x, h.y, h.z, h.a ?? cur.a), aUnc, null, extra);
    this.s.homed = true;
  }

  /**
   * `$J` jog. Assumption (Carvera/Z1 firmware): axis words are incremental unless G90 (absolute work
   * coords) or G53 (absolute machine coords) appears in the jog line. G20/G21 in the line set units for
   * the jog only; otherwise the modal units apply. F is the jog feed (modal F untouched); without F the
   * rapid rate is assumed. No modal state changes.
   */
  private jog(args: string, ctx: Ctx): void {
    const r = parseWords(args);
    if (typeof r === "string") {
      this.warn(ctx, `$J: ${r}`, "error");
      return;
    }
    let mode: "rel" | "abs" | "mcs" = "rel";
    let factor = this.s.units === "inch" ? 25.4 : 1;
    let feed: number | null = null;
    const val = new Float64Array(26).fill(NaN);
    const gs: number[] = [];
    for (const w of r.words) {
      if (w.letter === "G") {
        gs.push(Math.round(w.value * 10));
        continue;
      }
      const idx = L(w.letter);
      if (!["X", "Y", "Z", "A", "F"].includes(w.letter)) {
        this.warn(ctx, `$J: unsupported word ${w.letter}`, "error");
        return;
      }
      if (!Number.isNaN(val[idx]!)) {
        this.warn(ctx, `$J: duplicate word ${w.letter}`, "error");
        return;
      }
      val[idx] = w.value;
    }
    let g53 = false, g90 = false, g91 = false;
    for (const g of gs) {
      if (g === 200) factor = 25.4;
      else if (g === 210) factor = 1;
      else if (g === 530) g53 = true;
      else if (g === 900) g90 = true;
      else if (g === 910) g91 = true;
      else {
        this.warn(ctx, `$J: unsupported ${fmtCode("G", g)}`, "error");
        return;
      }
    }
    if (g91 && (g90 || g53)) {
      this.warn(ctx, "$J: conflicting distance modes", "error");
      return;
    }
    if (g53) mode = "mcs";
    else if (g90) mode = "abs";
    if (!Number.isNaN(val[IF]!)) feed = val[IF]! * factor;
    const t = this.target(val, mode === "mcs", mode === "rel", factor);
    if (!this.anyAxis(val)) {
      this.warn(ctx, "$J without axis words", "error");
      return;
    }
    this.emit(ctx, "jog", t.to, t.unc, feed);
  }

  private anyAxis(val: Float64Array): boolean {
    return !Number.isNaN(val[IX]!) || !Number.isNaN(val[IY]!) || !Number.isNaN(val[IZ]!) || !Number.isNaN(val[IA]!);
  }

  /** Computes a machine-coordinate target from axis words. */
  private target(val: Float64Array, mcs: boolean, relative: boolean, factor: number): Target {
    const m = this.s.mpos;
    const off = this.offset();
    const offUnc = this.offsetUnc();
    const posUnc = this.s.uncertain.position;
    let unc = 0;
    const out = [0, 0, 0, 0];
    for (let k = 0; k < 4; k++) {
      const ax = AXES[k]!;
      const bit = AXIS_BIT[ax];
      const raw = val[AXIS_LETTER_IDX[ax]]!;
      if (Number.isNaN(raw)) {
        out[k] = m[ax];
        unc |= posUnc & bit;
        continue;
      }
      const v = ax === "a" ? raw : raw * factor;
      if (mcs) out[k] = v;
      else if (relative) {
        out[k] = m[ax] + v;
        unc |= posUnc & bit;
      } else {
        out[k] = v + off[ax];
        unc |= offUnc & bit;
      }
    }
    return { to: v4(out[0]!, out[1]!, out[2]!, out[3]!), unc };
  }

  private gcode(words: Word[], ctx: Ctx): void {
    const s = this.s;
    const val = new Float64Array(26).fill(NaN);
    const groups = new Map<string, number>();
    const unknownG: number[] = [];
    const mGroups = new Map<string, number>();
    const otherM: number[] = [];
    const coolant: number[] = [];
    let present = 0;
    for (const w of words) {
      if (w.letter === "G" || w.letter === "M") {
        const c = Math.round(w.value * 10);
        if (Math.abs(c - w.value * 10) > 1e-6 || c < 0) {
          this.warn(ctx, `malformed ${w.letter} code ${w.value}`, "error");
          return;
        }
        const grp = (w.letter === "G" ? G_GROUP : M_GROUP).get(c);
        if (grp === undefined) {
          (w.letter === "G" ? unknownG : otherM).push(c);
          continue;
        }
        if (w.letter === "M" && grp === "coolant") {
          coolant.push(c);
          continue;
        }
        const map = w.letter === "G" ? groups : mGroups;
        const prev = map.get(grp);
        if (prev !== undefined) {
          if (prev === c) continue;
          this.warn(ctx, `modal group conflict: ${fmtCode(w.letter, prev)} and ${fmtCode(w.letter, c)}`, "error");
          return;
        }
        map.set(grp, c);
        continue;
      }
      const idx = L(w.letter);
      if (!Number.isNaN(val[idx]!)) {
        this.warn(ctx, `duplicate word ${w.letter}`, "error");
        return;
      }
      val[idx] = w.value;
      present |= 1 << idx;
    }

    if (coolant.includes(90) && coolant.some((c) => c !== 90)) {
      this.warn(ctx, "modal group conflict: M9 with M7/M8", "error");
      return;
    }

    // Unknown codes and letters: report, make this line's moves uncertain, and taint state.
    for (const c of unknownG) {
      this.warn(ctx, `unsupported G-code ${fmtCode("G", c)}`, "unsupported");
      ctx.forceUncertain = true;
    }
    for (const c of otherM) {
      this.warn(ctx, `unsupported M-code ${fmtCode("M", c)}`, "unsupported");
      if (!BENIGN_M.has(c)) ctx.forceUncertain = true;
    }
    if (ctx.forceUncertain) {
      s.tainted = true;
      s.uncertain.position = ALL_AXES;
    }
    for (let i = 0; i < 26; i++) {
      if (present & (1 << i)) {
        const letter = String.fromCharCode(65 + i);
        if (!SUPPORTED_LETTERS.has(letter)) {
          this.warn(ctx, `unsupported word ${letter}`, "unsupported");
          ctx.forceUncertain = true;
        }
      }
    }
    let used = 0;
    const use = (idx: number): void => {
      used |= 1 << idx;
    };
    const has = (idx: number): boolean => !Number.isNaN(val[idx]!);
    const hasAxis = this.anyAxis(val);

    // Units first: all values on this line are in the line's units.
    const units = groups.get("units");
    if (units !== undefined) s.units = units === 200 ? "inch" : "mm";
    const factor = s.units === "inch" ? 25.4 : 1;

    // Validate axis-word consumers.
    const nonmodal = groups.get("nonmodal");
    const motionCode = groups.get("motion");
    const nonmodalTakesAxes = nonmodal !== undefined && nonmodal !== 40 && nonmodal !== 921;
    if (nonmodalTakesAxes && motionCode !== undefined && hasAxis && motionCode !== 800) {
      this.warn(ctx, `axis words claimed by both ${fmtCode("G", nonmodal)} and ${fmtCode("G", motionCode)}`, "error");
      return;
    }

    // F, S, T
    if (has(IF)) {
      use(IF);
      if (val[IF]! < 0) this.warn(ctx, "negative feed", "error");
      else s.feed = val[IF]! * factor;
    }
    if (has(IS)) {
      use(IS);
      if (val[IS]! < 0) this.warn(ctx, "negative spindle speed", "error");
      else {
        s.spindleSpeed = val[IS]!;
        if (s.spindle !== "off" && mGroups.get("spindle") === undefined) {
          ctx.events.push({ type: "spindle", line: ctx.line, state: s.spindle, speed: s.spindleSpeed });
        }
      }
    }
    if (has(IT)) {
      use(IT);
      const t = val[IT]!;
      if (!Number.isInteger(t) || t < 0) this.warn(ctx, `invalid tool number T${t}`, "error");
      else s.nextTool = t;
    }
    // M6
    if (mGroups.get("toolChange") !== undefined) {
      s.tool = s.nextTool;
      ctx.events.push({ type: "toolChange", line: ctx.line, tool: s.tool });
      if (this.toolChangeUncertain) {
        s.uncertain.position |= XYZ;
        s.uncertain.toolOffset |= AXIS_BIT.z;
      }
    }
    // M3/M4/M5
    const sp = mGroups.get("spindle");
    if (sp !== undefined) {
      s.spindle = sp === 30 ? "cw" : sp === 40 ? "ccw" : "off";
      ctx.events.push({ type: "spindle", line: ctx.line, state: s.spindle, speed: s.spindleSpeed });
    }
    // Coolant
    if (coolant.length > 0) {
      let { mist, flood } = s.coolant;
      for (const c of coolant) {
        if (c === 70) mist = true;
        else if (c === 80) flood = true;
        else mist = flood = false;
      }
      s.coolant = { mist, flood };
      ctx.events.push({ type: "coolant", line: ctx.line, mist, flood });
    }
    // G4 dwell (grbl_mode: P is seconds)
    if (nonmodal === 40) {
      use(IP);
      const secs = val[IP]!;
      if (Number.isNaN(secs) || secs < 0) this.warn(ctx, "G4 needs a non-negative P (seconds)", "error");
      else ctx.events.push({ type: "dwell", line: ctx.line, seconds: secs });
    }
    // Plane
    const plane = groups.get("plane");
    if (plane !== undefined) s.plane = plane === 170 ? "XY" : plane === 180 ? "ZX" : "YZ";
    // Cutter comp / TLO / path / feed mode
    if (groups.get("tlo") === 490) {
      s.toolOffset = ZERO;
      s.uncertain.toolOffset = 0;
      this.invalidateOffset();
    }
    // WCS select
    const wcs = groups.get("wcs");
    if (wcs !== undefined) {
      const name = `G${wcs / 10}` as WcsName;
      s.activeWcs = name;
      this.invalidateOffset();
      ctx.events.push({ type: "wcsSelect", line: ctx.line, wcs: name });
    }
    // Distance
    const dist = groups.get("distance");
    if (dist !== undefined) s.distance = dist === 900 ? "absolute" : "relative";
    // Retract
    const ret = groups.get("retract");
    if (ret !== undefined) s.retract = ret === 980 ? "initial" : "r";

    const g53 = groups.get("g53") !== undefined;

    // Non-modal axis consumers
    let axesConsumed = false;
    if (nonmodal !== undefined && nonmodal !== 40) {
      axesConsumed = true;
      this.nonModal(nonmodal, val, factor, use, has, ctx);
    }

    // Motion. G38.x is executed immediately by Smoothie's ZProbe and does not replace the modal motion mode.
    let probeMode: MotionMode = null;
    if (motionCode !== undefined) {
      const name = fmtCode("G", motionCode) as MotionMode;
      if (motionCode >= 382 && motionCode <= 385) probeMode = name;
      else s.motion = motionCode === 800 ? null : name;
    }
    const probeCode = probeMode === null ? undefined : motionCode;
    const mode: MotionMode = probeMode ?? s.motion;
    const hasArcWords = has(II) || has(IJ) || has(IK) || has(IR);
    const wantsMotion = !axesConsumed && (hasAxis || ((mode === "G2" || mode === "G3") && motionCode !== undefined && hasArcWords) || probeCode !== undefined);
    if (g53 && !(wantsMotion && (mode === "G0" || mode === "G1"))) {
      this.warn(ctx, "G53 only applies to G0/G1 moves on the same line", "unsupported");
    }
    if (wantsMotion) {
      for (const idx of [IX, IY, IZ, IA]) if (has(idx)) use(idx);
      if (mode === null) {
        this.warn(ctx, "axis words with no active motion mode (G80)", "unsupported");
      } else {
        this.motion(mode, val, factor, g53, use, has, ctx);
      }
    }

    // Program stops
    const stop = mGroups.get("stop");
    if (stop === 0 || stop === 10) ctx.events.push({ type: "pause", line: ctx.line, optional: stop === 10 });
    if (stop === 20 || stop === 300) {
      ctx.events.push({ type: "programEnd", line: ctx.line });
      s.programEnded = true;
      s.distance = "absolute";
      s.plane = "XY";
      s.activeWcs = "G54";
      s.spindle = "off";
      s.coolant = { mist: false, flood: false };
      s.motion = "G1";
      this.invalidateOffset();
    }

    // Unused words
    for (let i = 0; i < 26; i++) {
      if (present & (1 << i) && !(used & (1 << i))) {
        const letter = String.fromCharCode(65 + i);
        if (SUPPORTED_LETTERS.has(letter)) this.warn(ctx, `unused word ${letter}`, "unsupported");
      }
    }
  }

  private nonModal(
    code: number,
    val: Float64Array,
    factor: number,
    use: (i: number) => void,
    has: (i: number) => boolean,
    ctx: Ctx,
  ): void {
    const s = this.s;
    for (const idx of [IX, IY, IZ, IA]) if (has(idx)) use(idx);
    const axisVal = (ax: (typeof AXES)[number]): number => {
      const r = val[AXIS_LETTER_IDX[ax]]!;
      return ax === "a" ? r : r * factor;
    };
    const axisPresent = (ax: (typeof AXES)[number]): boolean => has(AXIS_LETTER_IDX[ax]);
    switch (code) {
      case 100: {
        // G10
        use(IL);
        use(IP);
        const l = val[IL]!;
        const p = has(IP) ? val[IP]! : 0;
        if (l !== 2 && l !== 20) {
          this.warn(ctx, Number.isNaN(l) ? "G10 without L" : `unsupported G10 L${l}`, "unsupported");
          return;
        }
        if (!Number.isInteger(p) || p < 0 || p > 6) {
          this.warn(ctx, `G10 invalid P${p}`, "error");
          return;
        }
        const w: WcsName = p === 0 ? s.activeWcs : WCS_NAMES[p - 1]!;
        if (has(IR)) {
          use(IR);
          this.warn(ctx, "G10 R (WCS rotation) is not modelled", "unsupported");
          s.uncertain.wcs[w] = ALL_AXES;
          s.tainted = true;
        }
        const cur = s.wcsOffsets[w];
        const o = { x: cur.x, y: cur.y, z: cur.z, a: cur.a };
        let unc = s.uncertain.wcs[w];
        for (const ax of AXES) {
          if (!axisPresent(ax)) continue;
          const bit = AXIS_BIT[ax];
          if (l === 2) {
            o[ax] = axisVal(ax);
            if (!has(IR)) unc &= ~bit;
          } else {
            // L20: make current position read as the given work value.
            o[ax] = s.mpos[ax] - s.g92Offset[ax] - s.toolOffset[ax] - axisVal(ax);
            unc = (unc & ~bit) | ((s.uncertain.position | s.uncertain.g92 | s.uncertain.toolOffset) & bit);
          }
        }
        s.wcsOffsets[w] = v4(o.x, o.y, o.z, o.a);
        s.uncertain.wcs[w] = unc;
        this.invalidateOffset();
        ctx.events.push({ type: "offsetChange", line: ctx.line, command: `G10 L${l}`, wcs: w });
        return;
      }
      case 920: {
        const o = { ...s.g92Offset };
        let unc = s.uncertain.g92;
        const wo = s.wcsOffsets[s.activeWcs];
        const wu = s.uncertain.wcs[s.activeWcs];
        for (const ax of AXES) {
          if (!axisPresent(ax)) continue;
          const bit = AXIS_BIT[ax];
          o[ax] = s.mpos[ax] - wo[ax] - s.toolOffset[ax] - axisVal(ax);
          unc = (unc & ~bit) | ((s.uncertain.position | wu | s.uncertain.toolOffset) & bit);
        }
        s.g92Offset = v4(o.x, o.y, o.z, o.a);
        s.uncertain.g92 = unc;
        this.invalidateOffset();
        ctx.events.push({ type: "offsetChange", line: ctx.line, command: "G92" });
        return;
      }
      case 921:
        s.g92Offset = ZERO;
        s.uncertain.g92 = 0;
        this.invalidateOffset();
        ctx.events.push({ type: "offsetChange", line: ctx.line, command: "G92.1" });
        return;
      case 281:
      case 301: {
        const which = code === 281 ? "g28" : "g30";
        s.storedPositions = {
          ...s.storedPositions,
          [which]: s.mpos,
          known: { ...s.storedPositions.known, [which]: s.uncertain.position === 0 },
        };
        ctx.events.push({ type: "storePosition", line: ctx.line, which });
        return;
      }
      case 282:
        this.doHome(ctx);
        return;
      case 280:
      case 300: {
        const stored = code === 280 ? s.storedPositions.g28 : s.storedPositions.g30;
        const hasAx = AXES.some(axisPresent);
        const known = s.storedPositions.known[code === 280 ? "g28" : "g30"];
        if (this.g28Mode === "grbl") {
          if (hasAx) {
            const t = this.target(val, false, s.distance === "relative", factor);
            this.emit(ctx, "rapid", t.to, t.unc, null, { uncertain: true });
          }
          this.emit(ctx, "rapid", stored, known ? 0 : ALL_AXES, null, { uncertain: true });
        } else {
          if (hasAx) this.warn(ctx, `${fmtCode("G", code)} axis words are ignored by Smoothieware (no intermediate point)`, "unsupported");
          const cur = s.mpos;
          const posU = s.uncertain.position;
          const unc = (posU & (AXIS_BIT.z | AXIS_BIT.a)) | (known ? 0 : AXIS_BIT.x | AXIS_BIT.y);
          this.emit(ctx, "rapid", v4(stored.x, stored.y, cur.z, cur.a), unc, null, { uncertain: true });
        }
        return;
      }
    }
  }

  private motion(
    mode: Exclude<MotionMode, null>,
    val: Float64Array,
    factor: number,
    g53: boolean,
    use: (i: number) => void,
    has: (i: number) => boolean,
    ctx: Ctx,
  ): void {
    const s = this.s;
    const relative = s.distance === "relative";
    if (g53 && relative && (mode === "G0" || mode === "G1")) {
      this.warn(ctx, "G53 in G91: treated as absolute machine coordinates (firmware behaviour unverified)", "unsupported");
      ctx.forceUncertain = true;
    }
    const mcs = g53 && (mode === "G0" || mode === "G1");
    switch (mode) {
      case "G0": {
        const t = this.target(val, mcs, relative && !mcs, factor);
        this.emit(ctx, "rapid", t.to, t.unc, null);
        return;
      }
      case "G1": {
        if (s.feed <= 0) this.warn(ctx, "G1 with no feed rate set");
        const t = this.target(val, mcs, relative && !mcs, factor);
        this.emit(ctx, "feed", t.to, t.unc, s.feed);
        return;
      }
      case "G2":
      case "G3":
        this.arc(mode === "G2", val, factor, use, has, ctx);
        return;
      case "G38.2":
      case "G38.3":
      case "G38.4":
      case "G38.5": {
        if (s.feed <= 0) {
          this.warn(ctx, `${mode} requires a feed rate`, "error");
          return;
        }
        if (!this.anyAxis(val)) {
          this.warn(ctx, `${mode} without axis words`, "error");
          return;
        }
        // Z1 firmware (ZProbe.cpp probe_XYZ -> delta_move): axis words are a relative delta in mm,
        // regardless of G90/G91.
        const t = this.target(val, false, true, factor);
        const from = s.mpos;
        let moved = 0;
        for (const ax of AXES) if (t.to[ax] !== from[ax]) moved |= AXIS_BIT[ax];
        ctx.events.push({ type: "probe", line: ctx.line, mode });
        // Contact stops the move early: endpoint is the commanded target (worst case), position after is unknown.
        this.emit(ctx, "probe", t.to, t.unc | moved, s.feed, { probe: true, uncertain: true });
        return;
      }
      case "G81":
      case "G82":
      case "G83":
        this.cannedCycle(mode, val, factor, use, has, ctx);
        return;
    }
  }

  private arc(cw: boolean, val: Float64Array, factor: number, use: (i: number) => void, has: (i: number) => boolean, ctx: Ctx): void {
    const s = this.s;
    if (s.feed <= 0) this.warn(ctx, "arc with no feed rate set");
    const t = this.target(val, false, s.distance === "relative", factor);
    const from = s.mpos;
    const to = t.to;
    // plane axes: [axis0, axis1, linear], offset letters
    const [a0, a1, lin, o0, o1] =
      s.plane === "XY" ? (["x", "y", "z", II, IJ] as const)
      : s.plane === "ZX" ? (["z", "x", "y", IK, II] as const)
      : (["y", "z", "x", IJ, IK] as const);
    const wrongOffset = s.plane === "XY" ? IK : s.plane === "ZX" ? IJ : II;
    if (has(wrongOffset)) {
      use(wrongOffset);
      this.warn(ctx, `arc offset ${String.fromCharCode(65 + wrongOffset)} is not in the ${s.plane} plane`, "error");
      return;
    }
    const s0 = from[a0], s1 = from[a1], e0 = to[a0], e1 = to[a1];
    let c0: number, c1: number;
    let unc = t.unc;
    if (has(IR)) {
      use(IR);
      if (has(o0) || has(o1)) {
        use(o0);
        use(o1);
        this.warn(ctx, "arc with both R and I/J/K", "error");
        return;
      }
      let r = val[IR]! * factor;
      const x = e0 - s0, y = e1 - s1;
      const d2 = x * x + y * y;
      if (d2 < 1e-12) {
        this.warn(ctx, "R-form arc with identical start and end (full circle needs I/J/K)", "error");
        return;
      }
      let h = 4 * r * r - d2;
      if (h < 0) {
        if (h < -1e-6 * Math.max(1, r * r)) {
          this.warn(ctx, `arc radius R${val[IR]} too small for chord ${Math.sqrt(d2).toFixed(4)} mm`, "error");
          s.uncertain.position |= XYZ;
          return;
        }
        h = 0;
      }
      let hd = -Math.sqrt(h) / Math.sqrt(d2);
      if (!cw) hd = -hd;
      if (r < 0) {
        hd = -hd;
        r = -r;
      }
      c0 = s0 + 0.5 * (x - y * hd);
      c1 = s1 + 0.5 * (y + x * hd);
    } else {
      if (!has(o0) && !has(o1)) {
        this.warn(ctx, "arc without I/J/K or R", "error");
        return;
      }
      use(o0);
      use(o1);
      c0 = s0 + (has(o0) ? val[o0]! * factor : 0);
      c1 = s1 + (has(o1) ? val[o1]! * factor : 0);
    }
    const r = Math.hypot(s0 - c0, s1 - c1);
    const rEnd = Math.hypot(e0 - c0, e1 - c1);
    if (r < 1e-9) {
      this.warn(ctx, "arc with zero radius", "error");
      return;
    }
    const mismatch = Math.abs(rEnd - r);
    if (mismatch > 0.005 && mismatch > 0.001 * r) {
      this.warn(ctx, `arc radius mismatch: start ${r.toFixed(4)} end ${rEnd.toFixed(4)} mm`, "unsupported");
      unc |= XYZ;
      ctx.forceUncertain = true;
    }
    const ts = Math.atan2(s1 - c1, s0 - c0);
    const te = Math.atan2(e1 - c1, e0 - c0);
    let sweep = te - ts;
    const EPS = 5e-7;
    if (cw) {
      if (sweep >= -EPS) sweep -= 2 * Math.PI;
    } else if (sweep <= EPS) sweep += 2 * Math.PI;
    const step = r > this.arcTol ? 2 * Math.acos(1 - this.arcTol / r) : Math.PI / 2;
    let n = Math.ceil(Math.abs(sweep) / step);
    if (n < 1) n = 1;
    if (n > this.maxArcSeg) n = this.maxArcSeg;
    // Uniform steps plus the axis-extreme (cardinal) angles inside the sweep, so bounds are exact.
    const fracs: number[] = [];
    for (let i = 1; i < n; i++) fracs.push(i / n);
    const lo = Math.min(ts, ts + sweep), hi = Math.max(ts, ts + sweep);
    const HALF_PI = Math.PI / 2;
    for (let k = Math.ceil(lo / HALF_PI); k * HALF_PI < hi; k++) {
      const f = (k * HALF_PI - ts) / sweep;
      if (f > 1e-9 && f < 1 - 1e-9) fracs.push(f);
    }
    if (fracs.length > n - 1) fracs.sort((p, q) => p - q);
    const path: number[] = new Array<number>((fracs.length + 1) * 4);
    const dl = to[lin] - from[lin];
    const da = to.a - from.a;
    const k0 = a0 === "x" ? 0 : a0 === "y" ? 1 : 2;
    const k1 = a1 === "x" ? 0 : a1 === "y" ? 1 : 2;
    const kl = lin === "x" ? 0 : lin === "y" ? 1 : 2;
    for (let i = 0; i < fracs.length; i++) {
      const f = fracs[i]!;
      const ang = ts + sweep * f;
      const b = i * 4;
      path[b + k0] = c0 + r * Math.cos(ang);
      path[b + k1] = c1 + r * Math.sin(ang);
      path[b + kl] = from[lin] + dl * f;
      path[b + 3] = from.a + da * f;
    }
    const b = fracs.length * 4;
    path[b] = to.x;
    path[b + 1] = to.y;
    path[b + 2] = to.z;
    path[b + 3] = to.a;
    this.emit(ctx, "arc", to, unc, s.feed, { path });
  }

  /**
   * G81/G82/G83 expanded into rapid/feed moves (marked uncertain: Smoothie's drilling module
   * details such as peck re-entry height are not verified). Initial level = Z when the cycle runs.
   */
  private cannedCycle(mode: "G81" | "G82" | "G83", val: Float64Array, factor: number, use: (i: number) => void, has: (i: number) => boolean, ctx: Ctx): void {
    const s = this.s;
    const c = s.cycle;
    if (has(IR)) {
      use(IR);
      c.r = val[IR]! * factor;
    }
    if (has(IZ)) c.z = val[IZ]! * factor;
    if (has(IQ)) {
      use(IQ);
      c.q = val[IQ]! * factor;
    }
    if (has(IP)) {
      use(IP);
      c.p = val[IP]!;
    }
    let repeats = 1;
    if (has(IL)) {
      use(IL);
      repeats = val[IL]!;
      if (!Number.isInteger(repeats) || repeats < 1) {
        this.warn(ctx, `invalid L${repeats}`, "error");
        return;
      }
    }
    if (c.r === null || c.z === null) {
      this.warn(ctx, `${mode} needs R and Z`, "error");
      return;
    }
    if (mode === "G83" && (c.q === null || c.q <= 0)) {
      this.warn(ctx, "G83 needs Q > 0", "error");
      return;
    }
    if (has(IA)) {
      this.warn(ctx, `${mode} with A word is not supported`, "unsupported");
      return;
    }
    if (s.feed <= 0) this.warn(ctx, `${mode} with no feed rate set`);
    const relative = s.distance === "relative";
    if (!relative && repeats > 1) this.warn(ctx, "L repeats in G90 drill the same hole repeatedly");
    const save = ctx.forceUncertain;
    ctx.forceUncertain = true;
    const off = this.offset();
    const zUnc = (relative ? s.uncertain.position : this.offsetUnc()) & AXIS_BIT.z;
    for (let rep = 0; rep < repeats; rep++) {
      const cur = s.mpos;
      const initialZ = cur.z;
      const rZ = relative ? cur.z + c.r : c.r + off.z;
      const bottom = relative ? rZ + c.z : c.z + off.z;
      const clearZ = s.retract === "initial" ? Math.max(initialZ, rZ) : rZ;
      let x = cur.x, y = cur.y;
      const xyUnc = { x: 0, y: 0 };
      for (const [ax, idx] of [["x", IX], ["y", IY]] as const) {
        if (!has(idx)) {
          xyUnc[ax] = s.uncertain.position & AXIS_BIT[ax];
          continue;
        }
        const v = val[idx]! * factor;
        if (relative) {
          if (ax === "x") x = cur.x + v;
          else y = cur.y + v;
          xyUnc[ax] = s.uncertain.position & AXIS_BIT[ax];
        } else {
          if (ax === "x") x = v + off.x;
          else y = v + off.y;
          xyUnc[ax] = this.offsetUnc() & AXIS_BIT[ax];
        }
      }
      const a = cur.a;
      const xyU = xyUnc.x | xyUnc.y | (s.uncertain.position & AXIS_BIT.a);
      if (cur.z < rZ) this.emit(ctx, "rapid", v4(cur.x, cur.y, rZ, a), (s.uncertain.position & ~AXIS_BIT.z) | zUnc, null);
      this.emit(ctx, "rapid", v4(x, y, s.mpos.z, a), xyU | (s.uncertain.position & AXIS_BIT.z), null);
      this.emit(ctx, "rapid", v4(x, y, rZ, a), xyU | zUnc, null);
      if (mode === "G83") {
        let depth = rZ;
        let first = true;
        while (depth > bottom + 1e-9) {
          const next = Math.max(bottom, depth - c.q!);
          if (!first) this.emit(ctx, "rapid", v4(x, y, depth, a), xyU | zUnc, null);
          this.emit(ctx, "feed", v4(x, y, next, a), xyU | zUnc, s.feed);
          depth = next;
          first = false;
          if (depth > bottom + 1e-9) this.emit(ctx, "rapid", v4(x, y, rZ, a), xyU | zUnc, null);
        }
      } else {
        this.emit(ctx, "feed", v4(x, y, bottom, a), xyU | zUnc, s.feed);
        if (mode === "G82" && c.p !== null) ctx.events.push({ type: "dwell", line: ctx.line, seconds: c.p });
      }
      this.emit(ctx, "rapid", v4(x, y, clearZ, a), xyU | zUnc, null);
    }
    ctx.forceUncertain = save;
  }
}
