import { parseLine, type Word } from "./parse.js";

/**
 * A file that lowers Z before it has moved over the work. At the start of a file the head is
 * wherever the last job, jog or plan left it, and after a tool change (M6) the Z1 firmware leaves
 * it over the tool setter (ATCHandler: measure, then `G53 G0 Z-20` at the setter's X Y). A Z move
 * in work coordinates there (`G0 Z5`) drives the new tool down into the setter or the clamps.
 *
 * Safe entries move X Y first at the height the head is at, or lift in machine coordinates first
 * (`G53 G0 Z-1`), as Makera Studio's and Fusion's posts do.
 */
export interface EntryPlunge {
  /** 1-based line number */
  line: number;
  /** The line as written */
  text: string;
  /** After an M6 (head over the tool setter); false: at the start of the file. */
  afterToolChange: boolean;
}

/** G codes on a line that make its axis words something other than a move. */
const NOT_MOTION = new Set([4, 10, 28, 30, 38.2, 38.3, 38.4, 38.5, 38.6, 43, 43.1, 49, 92, 92.1, 92.2, 92.3]);

const has = (ws: Word[], l: string) => ws.some((w) => w.letter === l);
const gs = (ws: Word[]) => ws.filter((w) => w.letter === "G").map((w) => Math.round(w.value * 10) / 10);

/** Every Z move that comes before the first X/Y move, at the file's start and after each M6. */
export function entryPlunges(text: string): EntryPlunge[] {
  const out: EntryPlunge[] = [];
  let needXY = true;
  let afterToolChange = false;
  let relative = false;
  let motion = true; // G0 is modal at power-up
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    const p = parseLine(raw);
    if (p.kind !== "gcode") continue;
    const ws = p.words;
    const g = gs(ws);
    if (g.includes(90)) relative = false;
    if (g.includes(91)) relative = true;
    if (g.some((v) => v === 0 || v === 1 || v === 2 || v === 3)) motion = true;
    if (g.includes(80)) motion = false;
    if (ws.some((w) => w.letter === "M" && Math.round(w.value * 10) === 60)) {
      needXY = true;
      afterToolChange = true;
      continue;
    }
    if (!needXY || !motion || g.some((v) => NOT_MOTION.has(v))) continue;
    const xy = has(ws, "X") || has(ws, "Y");
    if (xy) {
      needXY = false;
      continue;
    }
    const z = ws.find((w) => w.letter === "Z");
    if (!z) continue;
    if (g.includes(53)) continue; // machine coordinates: a deliberate lift (G53 G0 Z-1)
    if (relative && z.value >= 0) continue; // a relative lift
    out.push({ line: i + 1, text: raw.trim(), afterToolChange });
    needXY = false; // one per entry
  }
  return out;
}

/** One sentence for Will or an agent about a file's first unsafe entry. */
export function entryPlungeText(e: EntryPlunge): string {
  return e.afterToolChange
    ? `Line ${e.line} (${e.text}) lowers Z right after a tool change, before moving over the work: the Z1 leaves the head over the tool setter after M6, so the tool goes down into it`
    : `Line ${e.line} (${e.text}) lowers Z before the file moves over the work, so the tool goes down wherever the head is now (over the tool setter after a tool change)`;
}
