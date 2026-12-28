import type { GEvent, Move } from "./types.js";

/**
 * What the time estimate knows about the machine's motion planner. It follows Smoothieware's
 * planner (Robot::append_milestone and Planner::append_block): each move runs at its feed (G0 at the
 * seek rate), slowed so no axis passes its max rate, with trapezoidal acceleration, corner speeds
 * from the junction deviation, and a lookahead of `plannerQueue` moves.
 */
export interface MotionLimits {
  /** G0 rate, mm/min. */
  seekRate: number;
  /** Per-axis max rate, mm/min (A in degrees/min). */
  maxRate: { x: number; y: number; z: number; a: number };
  /** mm/s². */
  acceleration: number;
  /** A-only moves, degrees/s². */
  aAcceleration: number;
  /** mm. */
  junctionDeviation: number;
  /** Moves the planner looks ahead; it plans to be able to stop at the end of them. */
  plannerQueue: number;
  /** Pause after the spindle starts or stops, seconds. */
  spindleOnSec: number;
  spindleOffSec: number;
  /** Seconds per M6. */
  toolChangeSec: number;
}

/** Infinite acceleration and no overheads: the time is each move's length over its feed. */
export function simpleLimits(seekRate: number): MotionLimits {
  return {
    seekRate,
    maxRate: { x: Infinity, y: Infinity, z: Infinity, a: Infinity },
    acceleration: Infinity,
    aAcceleration: Infinity,
    junctionDeviation: Infinity,
    plannerQueue: Infinity,
    spindleOnSec: 0,
    spindleOffSec: 0,
    toolChangeSec: 0,
  };
}

export interface TimeEstimate {
  seconds: number;
  /** Seconds from the start to the end of each line: index = 1-based line number, [0] = 0. */
  atLine: Float64Array;
}

interface Block {
  len: number;
  /** nominal speed, mm/s (deg/s for A-only) */
  v: number;
  acc: number;
  /** max entry speed (junction) */
  vj: number;
  line: number;
}

/** Estimated run time of a move list, with the time reached at each line. */
export function estimateTime(moves: readonly Move[], events: readonly GEvent[], lineCount: number, limits: MotionLimits, defaultFeed = 1000): TimeEstimate {
  const L = limits;
  const blocks: Block[] = [];
  let pux = 0, puy = 0, puz = 0, pv = 0; // previous unit vector and nominal speed (0 = no previous primary move)

  const add = (fx: number, fy: number, fz: number, fa: number, tx: number, ty: number, tz: number, ta: number, rateMmMin: number, line: number) => {
    const dx = tx - fx, dy = ty - fy, dz = tz - fz, da = ta - fa;
    const len = Math.hypot(dx, dy, dz);
    if (len < 1e-5) {
      if (Math.abs(da) < 1e-5) return;
      blocks.push({ len: Math.abs(da), v: Math.min(rateMmMin, L.maxRate.a) / 60, acc: L.aAcceleration, vj: 0, line });
      pv = 0;
      return;
    }
    let rate = rateMmMin / 60;
    for (const [d, max] of [[dx, L.maxRate.x], [dy, L.maxRate.y], [dz, L.maxRate.z]] as const) {
      const ad = Math.abs(d);
      if (ad < 1e-5) continue;
      const axisRate = (ad / len) * rate;
      if (axisRate > max / 60) rate *= max / 60 / axisRate;
    }
    const ux = dx / len, uy = dy / len, uz = dz / len;
    let vj = 0;
    if (pv > 0) {
      const cos = -(pux * ux + puy * uy + puz * uz);
      if (cos <= 0.9999) {
        vj = Math.min(pv, rate);
        if (cos >= -0.9999) {
          const s = Math.sqrt(0.5 * (1 - cos));
          vj = Math.min(vj, Math.sqrt((L.acceleration * L.junctionDeviation * s) / (1 - s)));
        }
      }
    }
    blocks.push({ len, v: rate, acc: L.acceleration, vj, line });
    pux = ux; puy = uy; puz = uz; pv = rate;
  };

  for (const m of moves) {
    const rate = m.kind === "rapid" || m.kind === "home" ? L.seekRate : m.feed !== null && m.feed > 0 ? m.feed : m.kind === "jog" ? L.seekRate : defaultFeed;
    const f = m.from;
    if (m.path) {
      const p = m.path;
      let px = f.x, py = f.y, pz = f.z, pa = f.a;
      for (let i = 0; i < p.length; i += 4) {
        add(px, py, pz, pa, p[i]!, p[i + 1]!, p[i + 2]!, p[i + 3]!, rate, m.line);
        px = p[i]!; py = p[i + 1]!; pz = p[i + 2]!; pa = p[i + 3]!;
      }
    } else {
      add(f.x, f.y, f.z, f.a, m.to.x, m.to.y, m.to.z, m.to.a, rate, m.line);
    }
  }

  const n = blocks.length;
  // Lookahead: the planner can only count on stopping within the moves it holds.
  const ahead = new Float64Array(n);
  if (Number.isFinite(L.plannerQueue)) {
    const q = Math.max(1, Math.floor(L.plannerQueue));
    let sum = 0;
    for (let i = n - 1; i >= 0; i--) {
      sum += blocks[i]!.len;
      if (i + q < n) sum -= blocks[i + q]!.len;
      ahead[i] = sum;
    }
  } else ahead.fill(Infinity);
  // entry[i] = speed entering block i; entry[n] = 0 (stop at the end)
  const entry = new Float64Array(n + 1);
  for (let i = n - 1; i >= 0; i--) {
    const b = blocks[i]!;
    entry[i] = Math.min(b.vj, Math.sqrt(entry[i + 1]! ** 2 + 2 * b.acc * b.len), Math.sqrt(2 * b.acc * ahead[i]!));
  }
  entry[0] = 0;
  for (let i = 0; i < n; i++) {
    const b = blocks[i]!;
    entry[i + 1] = Math.min(entry[i + 1]!, Math.sqrt(entry[i]! ** 2 + 2 * b.acc * b.len));
  }

  const perLine = new Float64Array(lineCount + 2);
  const at = (line: number) => Math.min(Math.max(line, 0), lineCount + 1);
  for (let i = 0; i < n; i++) {
    const b = blocks[i]!;
    const v0 = entry[i]!, v1 = entry[i + 1]!, vn = Math.max(b.v, v0, v1), a = b.acc;
    let t: number;
    if (!Number.isFinite(a)) t = b.len / vn;
    else {
      const dAcc = (vn * vn - v0 * v0) / (2 * a), dDec = (vn * vn - v1 * v1) / (2 * a);
      if (dAcc + dDec <= b.len) t = (vn - v0) / a + (vn - v1) / a + (b.len - dAcc - dDec) / vn;
      else {
        const vp = Math.sqrt((2 * a * b.len + v0 * v0 + v1 * v1) / 2);
        t = (vp - v0) / a + (vp - v1) / a;
      }
    }
    const k = at(b.line);
    perLine[k] = perLine[k]! + t;
  }
  let spinning = false;
  for (const e of events) {
    let t = 0;
    if (e.type === "dwell") t = e.seconds;
    else if (e.type === "toolChange") t = L.toolChangeSec;
    else if (e.type === "spindle") {
      if (e.state !== "off" && !spinning) t = L.spindleOnSec;
      else if (e.state === "off" && spinning) t = L.spindleOffSec;
      spinning = e.state !== "off";
    }
    const k = at(e.line);
    perLine[k] = perLine[k]! + t;
  }

  const atLine = new Float64Array(lineCount + 1);
  let total = perLine[0]!;
  for (let i = 1; i <= lineCount; i++) {
    total += perLine[i]!;
    atLine[i] = total;
  }
  total += perLine[lineCount + 1]!;
  if (lineCount > 0) atLine[lineCount] = total;
  return { seconds: total, atLine };
}

/**
 * At most `max` [line, seconds] points of a TimeEstimate, from [0, 0] to [lastLine, total], for
 * interpolating the time at a line (@spindlemate/protocol timeAtLine).
 */
export function timeCurve(est: TimeEstimate, max = 120): [number, number][] {
  const a = est.atLine;
  const last = a.length - 1;
  const out: [number, number][] = [[0, 0]];
  if (last <= 0) return out;
  const step = Math.max(est.seconds / max, 1e-9);
  const lineStep = Math.max(1, Math.ceil(last / max));
  let pl = 0, pt = 0;
  for (let i = 1; i < last; i++) {
    if (a[i]! - pt >= step || i - pl >= lineStep) {
      out.push([i, round(a[i]!)]);
      pl = i;
      pt = a[i]!;
    }
  }
  out.push([last, round(a[last]!)]);
  return out;
}

const round = (s: number) => Math.round(s * 10) / 10;

