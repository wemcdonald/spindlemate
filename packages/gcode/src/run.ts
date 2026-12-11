import { Interpreter } from "./interpreter.js";
import { parseLine } from "./parse.js";
import { estimateTime, simpleLimits } from "./timing.js";
import type {
  Bounds,
  GEvent,
  InitialState,
  InterpreterOptions,
  MachineState,
  Move,
  MoveKind,
  Vec4,
  Warning,
  WcsName,
} from "./types.js";

export interface RunResult {
  moves: Move[];
  events: GEvent[];
  warnings: Warning[];
  /** Subset of warnings with `error: true`. */
  errors: Warning[];
  /** Number of lines with an unsupported/error warning. */
  unsupportedLines: number;
  bounds: { machine: Bounds | null; work: Bounds | null };
  /** Run time from opts.motion (see estimateTime); without it, rapids at rapidRate and feeds at F, plus dwells. */
  estimatedSeconds: number;
  /** Seconds from the start to the end of each line: index = line number, [0] = 0. */
  timeAtLine: Float64Array;
  toolsUsed: number[];
  wcsUsed: WcsName[];
  spindleMax: number;
  lineCount: number;
  /** Lines after M2/M30 that were not interpreted. */
  linesAfterEnd: number;
  anyUncertain: boolean;
  finalState: MachineState;
}

/** Interprets a whole file. Stops at M2/M30 (the controller ends the program there). */
export function run(text: string, init: InitialState = {}, opts: InterpreterOptions = {}): RunResult {
  const it = new Interpreter(init, opts);
  const moves: Move[] = [];
  const events: GEvent[] = [];
  const warnings: Warning[] = [];
  const lines = text.split(/\r?\n/);
  // a trailing newline does not make an extra line
  const lineCount = lines.length > 0 && lines[lines.length - 1] === "" ? lines.length - 1 : lines.length;
  const tools = new Set<number>();
  const wcs = new Set<WcsName>([it.state.activeWcs]);
  let spindleMax = 0;
  let linesAfterEnd = 0;
  let unsupportedLines = 0;
  let i = 0;
  for (; i < lineCount; i++) {
    const evStart = events.length;
    const wStart = warnings.length;
    it.exec(lines[i]!, i + 1, moves, events, warnings);
    for (let k = wStart; k < warnings.length; k++) {
      if (warnings[k]!.unsupported) {
        unsupportedLines++;
        break;
      }
    }
    for (let k = evStart; k < events.length; k++) {
      const e = events[k]!;
      if (e.type === "toolChange" && e.tool !== null) tools.add(e.tool);
      else if (e.type === "wcsSelect") wcs.add(e.wcs);
      else if (e.type === "spindle" && e.state !== "off" && e.speed > spindleMax) spindleMax = e.speed;
    }
    if (it.state.programEnded) {
      i++;
      break;
    }
  }
  for (; i < lineCount; i++) if (parseLine(lines[i]!).kind !== "empty") linesAfterEnd++;
  if (linesAfterEnd > 0) {
    warnings.push({ line: lineCount, message: `${linesAfterEnd} non-empty line(s) after program end were not interpreted` });
  }
  const st = it.state;
  const s = summarize(moves, events, it.rapid, it.defaultFeed);
  const time = estimateTime(moves, events, lineCount, opts.motion ?? simpleLimits(it.rapid), it.defaultFeed);
  return {
    moves,
    events,
    warnings,
    errors: warnings.filter((w) => w.error),
    unsupportedLines,
    bounds: { machine: s.machine, work: s.work },
    estimatedSeconds: time.seconds,
    timeAtLine: time.atLine,
    toolsUsed: [...tools].sort((a, b) => a - b),
    wcsUsed: [...wcs].sort(),
    spindleMax: Math.max(spindleMax, st.spindle !== "off" ? st.spindleSpeed : 0),
    lineCount,
    linesAfterEnd,
    anyUncertain: s.anyUncertain,
    finalState: it.snapshot(),
  };
}

class BoundsAcc {
  minX = Infinity; minY = Infinity; minZ = Infinity; minA = Infinity;
  maxX = -Infinity; maxY = -Infinity; maxZ = -Infinity; maxA = -Infinity;
  add(x: number, y: number, z: number, a: number): void {
    if (x < this.minX) this.minX = x;
    if (x > this.maxX) this.maxX = x;
    if (y < this.minY) this.minY = y;
    if (y > this.maxY) this.maxY = y;
    if (z < this.minZ) this.minZ = z;
    if (z > this.maxZ) this.maxZ = z;
    if (a < this.minA) this.minA = a;
    if (a > this.maxA) this.maxA = a;
  }
  result(): Bounds | null {
    if (this.minX === Infinity) return null;
    return {
      min: { x: this.minX, y: this.minY, z: this.minZ, a: this.minA },
      max: { x: this.maxX, y: this.maxY, z: this.maxZ, a: this.maxA },
    };
  }
}

function segLen(ax: number, ay: number, az: number, aa: number, bx: number, by: number, bz: number, ba: number): number {
  const d = Math.hypot(bx - ax, by - ay, bz - az);
  return d > 0 ? d : Math.abs(ba - aa);
}

/** Bounds (machine + work, including arc points) and time estimate for a move list. */
export function summarize(
  moves: readonly Move[],
  events: readonly GEvent[] = [],
  rapidRate = 3000,
  defaultFeed = 1000,
): { machine: Bounds | null; work: Bounds | null; seconds: number; anyUncertain: boolean } {
  const mb = new BoundsAcc();
  const wb = new BoundsAcc();
  let minutes = 0;
  let anyUncertain = false;
  for (const m of moves) {
    if (m.uncertain) anyUncertain = true;
    const o = m.offset;
    const f = m.from;
    mb.add(f.x, f.y, f.z, f.a);
    wb.add(f.x - o.x, f.y - o.y, f.z - o.z, f.a - o.a);
    let len = 0;
    if (m.path) {
      const p = m.path;
      let px = f.x, py = f.y, pz = f.z, pa = f.a;
      for (let i = 0; i < p.length; i += 4) {
        const x = p[i]!, y = p[i + 1]!, z = p[i + 2]!, a = p[i + 3]!;
        mb.add(x, y, z, a);
        wb.add(x - o.x, y - o.y, z - o.z, a - o.a);
        len += segLen(px, py, pz, pa, x, y, z, a);
        px = x; py = y; pz = z; pa = a;
      }
    } else {
      const t = m.to;
      mb.add(t.x, t.y, t.z, t.a);
      wb.add(t.x - o.x, t.y - o.y, t.z - o.z, t.a - o.a);
      len = segLen(f.x, f.y, f.z, f.a, t.x, t.y, t.z, t.a);
    }
    const rate = m.kind === "rapid" || m.kind === "home" ? rapidRate : m.feed !== null && m.feed > 0 ? m.feed : m.kind === "jog" ? rapidRate : defaultFeed;
    minutes += len / rate;
  }
  let seconds = minutes * 60;
  for (const e of events) if (e.type === "dwell") seconds += e.seconds;
  return { machine: mb.result(), work: wb.result(), seconds, anyUncertain };
}

export const MOVE_KIND_INDEX: Readonly<Record<MoveKind, number>> = { rapid: 0, feed: 1, arc: 2, probe: 3, home: 4, jog: 5 };

export interface Polyline {
  /** Line-segment pairs [x0,y0,z0, x1,y1,z1, ...] in work coordinates (for THREE.LineSegments). */
  positions: Float32Array;
  /** Per segment: MOVE_KIND_INDEX of its move. */
  kinds: Uint8Array;
  /** Per segment: source line number. */
  lines: Uint32Array;
  /**
   * Work A (degrees) at each segment's two endpoints [a0, a1, ...], when any move has A ≠ 0 (a
   * rotary file). undefined for 3-axis files. Positions are the linear axes only; a viewer that
   * knows the rotary axis wraps them around it.
   */
  angles: Float32Array | undefined;
}

/** Flattens moves (arcs expanded) into typed arrays for a 3D preview. Work coordinates of each move's offset. */
export function toPolyline(moves: readonly Move[]): Polyline {
  let n = 0;
  for (const m of moves) n += m.path ? m.path.length / 4 : 1;
  const positions = new Float32Array(n * 6);
  const kinds = new Uint8Array(n);
  const lines = new Uint32Array(n);
  const hasA = moves.some((m) => Math.abs(m.from.a - m.offset.a) > 1e-9 || Math.abs(m.to.a - m.offset.a) > 1e-9);
  const angles = hasA ? new Float32Array(n * 2) : undefined;
  let s = 0;
  const putA = (o: Vec4, a0: number, a1: number): void => {
    if (!angles) return;
    angles[s * 2] = a0 - o.a;
    angles[s * 2 + 1] = a1 - o.a;
  };
  const put = (o: Vec4, ax: number, ay: number, az: number, bx: number, by: number, bz: number, k: number, line: number): void => {
    const b = s * 6;
    positions[b] = ax - o.x;
    positions[b + 1] = ay - o.y;
    positions[b + 2] = az - o.z;
    positions[b + 3] = bx - o.x;
    positions[b + 4] = by - o.y;
    positions[b + 5] = bz - o.z;
    kinds[s] = k;
    lines[s] = line;
    s++;
  };
  for (const m of moves) {
    const k = MOVE_KIND_INDEX[m.kind];
    const o = m.offset;
    if (m.path) {
      let px = m.from.x, py = m.from.y, pz = m.from.z, pa = m.from.a;
      const p = m.path;
      for (let i = 0; i < p.length; i += 4) {
        putA(o, pa, p[i + 3]!);
        put(o, px, py, pz, p[i]!, p[i + 1]!, p[i + 2]!, k, m.line);
        px = p[i]!; py = p[i + 1]!; pz = p[i + 2]!; pa = p[i + 3]!;
      }
    } else {
      putA(o, m.from.a, m.to.a);
      put(o, m.from.x, m.from.y, m.from.z, m.to.x, m.to.y, m.to.z, k, m.line);
    }
  }
  return { positions, kinds, lines, angles };
}
