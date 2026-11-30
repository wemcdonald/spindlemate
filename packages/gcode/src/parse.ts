export interface Word {
  /** Uppercase letter. */
  letter: string;
  value: number;
}

export type ParsedLine =
  | { kind: "empty"; raw: string; lineNumber?: number }
  | { kind: "gcode"; raw: string; words: Word[]; lineNumber?: number }
  /** `$H`, `$X`, `$J=G91 X1`, `$J X1`, `$#`... `command` is uppercase without `$` ('H', 'J', '#'). */
  | { kind: "dollar"; raw: string; command: string; args: string }
  /** Smoothie/Carvera console commands: `play /sd/x.nc`, `ls`, `config-set ...`. `command` lowercase. */
  | { kind: "shell"; raw: string; command: string; args: string }
  | { kind: "error"; raw: string; message: string };

const SHELL_RE = /^[A-Za-z][A-Za-z_\-.]/;

function isDigit(c: number): boolean {
  return c >= 48 && c <= 57;
}

/**
 * Parses one line. Never throws. Strips `( )` and `;` comments, `%`, N line numbers and a
 * trailing `*checksum` (verified, RepRap XOR). Whitespace is allowed between a letter and its
 * number but not inside a number.
 */
export function parseLine(input: string): ParsedLine {
  const raw = input;
  const s = input.trim();
  if (s.length === 0 || s[0] === "%") return { kind: "empty", raw };
  const c0 = s.charCodeAt(0);
  if (c0 === 36 /* $ */) return parseDollar(raw, s);
  if (SHELL_RE.test(s)) {
    const sp = s.search(/\s/);
    const command = (sp < 0 ? s : s.slice(0, sp)).toLowerCase();
    return { kind: "shell", raw, command, args: sp < 0 ? "" : s.slice(sp + 1).trim() };
  }
  if (c0 === 47 /* / */) return { kind: "error", raw, message: "block delete (/) not supported" };
  const r = parseWords(s);
  if (typeof r === "string") return { kind: "error", raw, message: r };
  const { words, lineNumber } = r;
  if (words.length === 0) {
    return lineNumber === undefined ? { kind: "empty", raw } : { kind: "empty", raw, lineNumber };
  }
  return lineNumber === undefined ? { kind: "gcode", raw, words } : { kind: "gcode", raw, words, lineNumber };
}

function parseDollar(raw: string, s: string): ParsedLine {
  const body = s.slice(1);
  if (/^J/i.test(body)) {
    let args = body.slice(1).trim();
    if (args.startsWith("=")) args = args.slice(1).trim();
    return { kind: "dollar", raw, command: "J", args };
  }
  const m = /^([^\s=]*)\s*=?\s*(.*)$/.exec(body);
  const command = (m?.[1] ?? "").toUpperCase();
  return { kind: "dollar", raw, command, args: (m?.[2] ?? "").trim() };
}

/** Tokenizes G-code words. Returns an error message string on malformed input. */
export function parseWords(s: string): { words: Word[]; lineNumber?: number } | string {
  const words: Word[] = [];
  let lineNumber: number | undefined;
  const n = s.length;
  let i = 0;
  while (i < n) {
    const c = s.charCodeAt(i);
    if (c === 32 || c === 9 || c === 13 || c === 10) {
      i++;
      continue;
    }
    if (c === 40 /* ( */) {
      const close = s.indexOf(")", i + 1);
      if (close < 0) return "unclosed comment '('";
      i = close + 1;
      continue;
    }
    if (c === 59 /* ; */) break;
    if (c === 42 /* * */) {
      const digits = s.slice(i + 1).trim();
      // allow a comment after the checksum
      const m = /^(\d+)\s*(;.*)?$/.exec(digits);
      if (!m) return "malformed checksum";
      let x = 0;
      for (let k = 0; k < i; k++) x ^= s.charCodeAt(k);
      if (x !== Number(m[1])) return `checksum mismatch (expected ${x}, got ${m[1]})`;
      break;
    }
    if (c === 35 /* # */ || c === 91 /* [ */) return "parameters/expressions (# or [ ]) not supported";
    const upper = c & ~32;
    if (upper < 65 || upper > 90) return `unexpected character '${s[i]}' at column ${i + 1}`;
    const letter = String.fromCharCode(upper);
    i++;
    while (i < n && (s.charCodeAt(i) === 32 || s.charCodeAt(i) === 9)) i++;
    if (i < n && (s[i] === "#" || s[i] === "[")) return "parameters/expressions (# or [ ]) not supported";
    const start = i;
    if (i < n && (s[i] === "+" || s[i] === "-")) i++;
    let digits = 0;
    while (i < n && isDigit(s.charCodeAt(i))) {
      i++;
      digits++;
    }
    if (i < n && s[i] === ".") {
      i++;
      while (i < n && isDigit(s.charCodeAt(i))) {
        i++;
        digits++;
      }
    }
    if (digits === 0) return `malformed number for word ${letter}`;
    if (i < n) {
      const nc = s.charCodeAt(i);
      if (nc === 46 || nc === 43 || nc === 45) return `malformed number for word ${letter}`;
    }
    const value = Number(s.slice(start, i));
    if (!Number.isFinite(value)) return `malformed number for word ${letter}`;
    if (letter === "N") {
      if (lineNumber !== undefined) return "duplicate N word";
      lineNumber = value;
      continue;
    }
    words.push({ letter, value });
  }
  return lineNumber === undefined ? { words } : { words, lineNumber };
}
