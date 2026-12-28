/**
 * Small text helpers for G-code files: split code from comments, find WCS selects, rewrite a WCS
 * slot in code only (never in comments), natural file-name order.
 */
import type { WcsSlot } from "@spindlemate/protocol";

export const WCS_SLOTS: readonly WcsSlot[] = ["G54", "G55", "G56", "G57", "G58", "G59"];

export interface Segment {
  code: boolean;
  text: string;
}

/** Split one line into code and comment segments (`( … )` and `; …` to end of line). */
export function segments(line: string): Segment[] {
  const out: Segment[] = [];
  let buf = "";
  let i = 0;
  const flush = () => {
    if (buf) out.push({ code: true, text: buf });
    buf = "";
  };
  while (i < line.length) {
    const c = line[i]!;
    if (c === ";") {
      flush();
      out.push({ code: false, text: line.slice(i) });
      return out;
    }
    if (c === "(") {
      const end = line.indexOf(")", i);
      flush();
      const stop = end < 0 ? line.length : end + 1;
      out.push({ code: false, text: line.slice(i, stop) });
      i = stop;
      continue;
    }
    buf += c;
    i++;
  }
  flush();
  return out;
}

/** The code part of a line, without comments, trimmed. */
export function codeOf(line: string): string {
  return segments(line)
    .filter((s) => s.code)
    .map((s) => s.text)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

/** The comment text of a line (without the `;` or parentheses), or undefined. */
export function commentOf(line: string): string | undefined {
  const parts = segments(line)
    .filter((s) => !s.code)
    .map((s) => s.text.replace(/^;+|^\(|\)$/g, "").trim())
    .filter(Boolean);
  return parts.length ? parts.join(" ") : undefined;
}

const SELECT = /\bG\s*0*(5[4-9])(?![.\d])/gi;

/** WCS slots a file selects explicitly, in first-use order. */
export function selectedWcs(text: string): WcsSlot[] {
  const out: WcsSlot[] = [];
  for (const line of text.split(/\r?\n/)) {
    const code = codeOf(line);
    for (const m of code.matchAll(SELECT)) {
      const w = `G${m[1]}` as WcsSlot;
      if (!out.includes(w)) out.push(w);
    }
  }
  return out;
}

/** WCS slots that G10 L20 / L2 lines store into (P0 = the active slot at that point). */
export function storedWcs(text: string, start: WcsSlot = "G54"): WcsSlot[] {
  const out: WcsSlot[] = [];
  let active: WcsSlot = start;
  for (const line of text.split(/\r?\n/)) {
    const code = codeOf(line).toUpperCase();
    if (!code) continue;
    if (/\bG\s*0*10(?![.\d])/.test(code) && /\bL\s*20?(?![.\d])/.test(code)) {
      const n = Number(/\bP\s*(\d+)/.exec(code)?.[1] ?? 0);
      const w = n === 0 ? active : WCS_SLOTS[n - 1];
      if (w && !out.includes(w)) out.push(w);
      continue;
    }
    const sel = /\bG\s*0*(5[4-9])(?![.\d])/.exec(code);
    if (sel) active = `G${sel[1]}` as WcsSlot;
  }
  return out;
}

/**
 * Rewrite a WCS slot in code only: selects (G54 -> G55) and G10 L2/L20 P<n> that name it.
 * Comments are left alone, so the file still explains itself.
 */
export function rewriteWcsLine(line: string, from: WcsSlot, to: WcsSlot): string {
  const fromN = WCS_SLOTS.indexOf(from) + 1;
  const toN = WCS_SLOTS.indexOf(to) + 1;
  const fromNum = from.slice(1);
  return segments(line)
    .map((s) => {
      if (!s.code) return s.text;
      let t = s.text.replace(new RegExp(`\\b([Gg]\\s*0*)${fromNum}(?![.\\d])`, "g"), (_m, g: string) => `${g}${to.slice(1)}`);
      if (/\bG\s*0*10(?![.\d])/i.test(t) && /\bL\s*20?(?![.\d])/i.test(t)) t = t.replace(new RegExp(`\\b([Pp]\\s*)${fromN}(?![.\\d])`), (_m, p: string) => `${p}${toN}`);
      return t;
    })
    .join("");
}

export function rewriteWcs(text: string, from: WcsSlot, to: WcsSlot): string {
  return text
    .split(/(\r?\n)/)
    .map((part) => (part === "\n" || part === "\r\n" ? part : rewriteWcsLine(part, from, to)))
    .join("");
}

/** Natural order: "op2" before "op10". */
export function naturalCompare(a: string, b: string): number {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
}

export function basename(path: string): string {
  return path.split("/").pop() ?? path;
}

export function stem(path: string): string {
  return basename(path).replace(/\.[^.]+$/, "");
}

/** Next WCS slot not in `used`, or undefined when all six are taken. */
export function freeSlot(used: Iterable<WcsSlot>): WcsSlot | undefined {
  const u = new Set(used);
  return WCS_SLOTS.find((w) => !u.has(w));
}

export const fmt = (n: number, digits = 3): string => {
  const r = Number(n.toFixed(digits));
  return String(Object.is(r, -0) ? 0 : r);
};

/** "-0.15" with a plain hyphen, so text shown to people copies into G-code. */
export const signed = (n: number, digits = 3): string => (n < 0 ? `-${fmt(-n, digits)}` : fmt(n, digits));
