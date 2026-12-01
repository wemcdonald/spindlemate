/**
 * Tiny, sandboxed expression language for process values, gates and adjustments.
 * Own tokenizer + recursive-descent parser; no eval/Function.
 *
 *   numbers       1, 0.05, .5, 1e-3
 *   names         h0, stem_d          (this op's values)
 *   refs          op30.runout         (another op's value on the same piece)
 *   arithmetic    + - * / ^ (power, right-assoc), unary - + !, parentheses
 *   comparison    < <= > >= == !=     (1 or 0)
 *   logic         && ||               (1 or 0)
 *   functions     sqrt abs min max avg atan2 deg rad sin cos tan hypot pow round floor ceil
 *   constants     pi
 *
 * Example (runout from 4 top touches): 0.5 * sqrt((h0 - h180)^2 + (h90 - h270)^2)
 */

export type ExprNode =
  | { t: "num"; v: number }
  | { t: "ref"; op: string | undefined; name: string }
  | { t: "un"; op: "-" | "+" | "!"; a: ExprNode }
  | { t: "bin"; op: BinOp; a: ExprNode; b: ExprNode }
  | { t: "call"; fn: string; args: ExprNode[] };

type BinOp = "+" | "-" | "*" | "/" | "^" | "<" | "<=" | ">" | ">=" | "==" | "!=" | "&&" | "||";

export class ExprError extends Error {
  constructor(
    message: string,
    readonly expr: string,
  ) {
    super(message);
    this.name = "ExprError";
  }
}

/** Resolves a name (op undefined = local) to a number, or undefined when unknown. */
export type Scope = (name: string, op: string | undefined) => number | undefined;

const FUNCS: Record<string, { min: number; max: number; f: (a: number[]) => number }> = {
  sqrt: { min: 1, max: 1, f: (a) => Math.sqrt(a[0]!) },
  abs: { min: 1, max: 1, f: (a) => Math.abs(a[0]!) },
  min: { min: 1, max: 64, f: (a) => Math.min(...a) },
  max: { min: 1, max: 64, f: (a) => Math.max(...a) },
  avg: { min: 1, max: 64, f: (a) => a.reduce((s, x) => s + x, 0) / a.length },
  atan2: { min: 2, max: 2, f: (a) => Math.atan2(a[0]!, a[1]!) },
  deg: { min: 1, max: 1, f: (a) => (a[0]! * 180) / Math.PI },
  rad: { min: 1, max: 1, f: (a) => (a[0]! * Math.PI) / 180 },
  sin: { min: 1, max: 1, f: (a) => Math.sin(a[0]!) },
  cos: { min: 1, max: 1, f: (a) => Math.cos(a[0]!) },
  tan: { min: 1, max: 1, f: (a) => Math.tan(a[0]!) },
  hypot: { min: 1, max: 64, f: (a) => Math.hypot(...a) },
  pow: { min: 2, max: 2, f: (a) => a[0]! ** a[1]! },
  round: { min: 1, max: 2, f: (a) => (a.length === 2 ? Math.round(a[0]! * 10 ** a[1]!) / 10 ** a[1]! : Math.round(a[0]!)) },
  floor: { min: 1, max: 1, f: (a) => Math.floor(a[0]!) },
  ceil: { min: 1, max: 1, f: (a) => Math.ceil(a[0]!) },
};

const CONSTS: Record<string, number> = { pi: Math.PI };

type Tok = { k: "num"; v: number; at: number } | { k: "id"; v: string; at: number } | { k: "op"; v: string; at: number } | { k: "end"; at: number };

const MAX_LEN = 2000;

function tokenize(src: string): Tok[] {
  if (src.length > MAX_LEN) throw new ExprError(`Expression is too long (${src.length} > ${MAX_LEN} chars)`, src);
  const out: Tok[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    const num = /^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(src.slice(i));
    if (num) {
      out.push({ k: "num", v: Number(num[0]), at: i });
      i += num[0].length;
      continue;
    }
    const id = /^[A-Za-z_][A-Za-z0-9_]*/.exec(src.slice(i));
    if (id) {
      out.push({ k: "id", v: id[0], at: i });
      i += id[0].length;
      continue;
    }
    const two = src.slice(i, i + 2);
    if (["<=", ">=", "==", "!=", "&&", "||"].includes(two)) {
      out.push({ k: "op", v: two, at: i });
      i += 2;
      continue;
    }
    if ("+-*/^()<>!,.".includes(c)) {
      out.push({ k: "op", v: c, at: i });
      i++;
      continue;
    }
    throw new ExprError(`Unexpected character "${c}" at position ${i + 1}`, src);
  }
  out.push({ k: "end", at: src.length });
  return out;
}

class Parser {
  private i = 0;
  constructor(
    private toks: Tok[],
    private src: string,
  ) {}

  parse(): ExprNode {
    const n = this.or();
    const t = this.peek();
    if (t.k !== "end") this.fail(`Unexpected ${describe(t)}`, t);
    return n;
  }

  private peek(): Tok {
    return this.toks[this.i]!;
  }
  private next(): Tok {
    return this.toks[this.i++]!;
  }
  private isOp(v: string): boolean {
    const t = this.peek();
    return t.k === "op" && t.v === v;
  }
  private expectOp(v: string): void {
    const t = this.next();
    if (t.k !== "op" || t.v !== v) this.fail(`Expected "${v}" but found ${describe(t)}`, t);
  }
  private fail(msg: string, t: Tok): never {
    throw new ExprError(`${msg} at position ${t.at + 1}`, this.src);
  }

  private or(): ExprNode {
    let a = this.and();
    while (this.isOp("||")) {
      this.next();
      a = { t: "bin", op: "||", a, b: this.and() };
    }
    return a;
  }
  private and(): ExprNode {
    let a = this.cmp();
    while (this.isOp("&&")) {
      this.next();
      a = { t: "bin", op: "&&", a, b: this.cmp() };
    }
    return a;
  }
  private cmp(): ExprNode {
    const a = this.add();
    const t = this.peek();
    if (t.k === "op" && ["<", "<=", ">", ">=", "==", "!="].includes(t.v)) {
      this.next();
      const b = this.add();
      const n: ExprNode = { t: "bin", op: t.v as BinOp, a, b };
      const t2 = this.peek();
      if (t2.k === "op" && ["<", "<=", ">", ">=", "==", "!="].includes(t2.v)) this.fail("Chained comparisons are not allowed; use &&", t2);
      return n;
    }
    return a;
  }
  private add(): ExprNode {
    let a = this.mul();
    for (;;) {
      const t = this.peek();
      if (t.k === "op" && (t.v === "+" || t.v === "-")) {
        this.next();
        a = { t: "bin", op: t.v, a, b: this.mul() };
      } else return a;
    }
  }
  private mul(): ExprNode {
    let a = this.unary();
    for (;;) {
      const t = this.peek();
      if (t.k === "op" && (t.v === "*" || t.v === "/")) {
        this.next();
        a = { t: "bin", op: t.v, a, b: this.unary() };
      } else return a;
    }
  }
  private unary(): ExprNode {
    const t = this.peek();
    if (t.k === "op" && (t.v === "-" || t.v === "+" || t.v === "!")) {
      this.next();
      return { t: "un", op: t.v, a: this.unary() };
    }
    return this.pow();
  }
  private pow(): ExprNode {
    const base = this.primary();
    if (this.isOp("^")) {
      this.next();
      return { t: "bin", op: "^", a: base, b: this.unary() }; // right-assoc; -2^2 = -(2^2)
    }
    return base;
  }
  private primary(): ExprNode {
    const t = this.next();
    if (t.k === "num") return { t: "num", v: t.v };
    if (t.k === "op" && t.v === "(") {
      const n = this.or();
      this.expectOp(")");
      return n;
    }
    if (t.k === "id") {
      if (this.isOp("(")) {
        this.next();
        const fn = Object.hasOwn(FUNCS, t.v) ? FUNCS[t.v] : undefined;
        if (!fn) this.fail(`Unknown function "${t.v}"`, t);
        const args: ExprNode[] = [];
        if (!this.isOp(")")) {
          args.push(this.or());
          while (this.isOp(",")) {
            this.next();
            args.push(this.or());
          }
        }
        this.expectOp(")");
        if (args.length < fn.min || args.length > fn.max) {
          const want = fn.min === fn.max ? `${fn.min}` : `${fn.min}-${fn.max}`;
          this.fail(`${t.v}() takes ${want} argument${fn.max === 1 ? "" : "s"}, got ${args.length}`, t);
        }
        return { t: "call", fn: t.v, args };
      }
      if (this.isOp(".")) {
        this.next();
        const n = this.next();
        if (n.k !== "id") this.fail(`Expected a value name after "${t.v}."`, n);
        return { t: "ref", op: t.v, name: n.v };
      }
      if (Object.hasOwn(CONSTS, t.v)) return { t: "num", v: CONSTS[t.v]! };
      return { t: "ref", op: undefined, name: t.v };
    }
    this.fail(`Unexpected ${describe(t)}`, t);
  }
}

function describe(t: Tok): string {
  if (t.k === "end") return "end of expression";
  if (t.k === "num") return `number ${t.v}`;
  return `"${t.v}"`;
}

const cache = new Map<string, ExprNode>();

/** Parse (cached). Throws ExprError with a position on bad syntax. */
export function parseExpr(src: string): ExprNode {
  const hit = cache.get(src);
  if (hit) return hit;
  const n = new Parser(tokenize(src), src).parse();
  if (cache.size > 2000) cache.clear();
  cache.set(src, n);
  return n;
}

/** Every value reference in an expression (for validation and dependency display). */
export function refsOf(src: string): { op: string | undefined; name: string }[] {
  const out: { op: string | undefined; name: string }[] = [];
  const walk = (n: ExprNode): void => {
    if (n.t === "ref") out.push({ op: n.op, name: n.name });
    else if (n.t === "un") walk(n.a);
    else if (n.t === "bin") {
      walk(n.a);
      walk(n.b);
    } else if (n.t === "call") n.args.forEach(walk);
  };
  walk(parseExpr(src));
  return out;
}

/** Evaluate to a finite number. Unknown names, division by zero and non-finite results throw ExprError. */
export function evaluate(src: string, scope: Scope): number {
  const root = parseExpr(src);
  const ev = (n: ExprNode): number => {
    switch (n.t) {
      case "num":
        return n.v;
      case "ref": {
        const v = scope(n.name, n.op);
        if (v === undefined || !Number.isFinite(v)) throw new ExprError(`Unknown value ${n.op ? `${n.op}.` : ""}${n.name}`, src);
        return v;
      }
      case "un": {
        const a = ev(n.a);
        return n.op === "-" ? -a : n.op === "+" ? a : a === 0 ? 1 : 0;
      }
      case "call":
        return FUNCS[n.fn]!.f(n.args.map(ev));
      case "bin": {
        if (n.op === "&&") return ev(n.a) !== 0 && ev(n.b) !== 0 ? 1 : 0;
        if (n.op === "||") return ev(n.a) !== 0 || ev(n.b) !== 0 ? 1 : 0;
        const a = ev(n.a);
        const b = ev(n.b);
        switch (n.op) {
          case "+":
            return a + b;
          case "-":
            return a - b;
          case "*":
            return a * b;
          case "/":
            if (b === 0) throw new ExprError("Division by zero", src);
            return a / b;
          case "^":
            return a ** b;
          case "<":
            return a < b ? 1 : 0;
          case "<=":
            return a <= b ? 1 : 0;
          case ">":
            return a > b ? 1 : 0;
          case ">=":
            return a >= b ? 1 : 0;
          case "==":
            return Math.abs(a - b) < 1e-9 ? 1 : 0;
          case "!=":
            return Math.abs(a - b) < 1e-9 ? 0 : 1;
        }
      }
    }
  };
  const v = ev(root);
  if (!Number.isFinite(v)) throw new ExprError(`Result is not a finite number (${v})`, src);
  return v;
}

/** Scope over local values plus `op.name` refs into other ops' values. */
export function scopeOf(local: Record<string, number>, ops: Record<string, Record<string, number>>): Scope {
  const own = (o: Record<string, number> | undefined, k: string) => (o && Object.hasOwn(o, k) ? o[k] : undefined);
  return (name, op) => (op === undefined ? own(local, name) : own(Object.hasOwn(ops, op) ? ops[op] : undefined, name));
}

/** Format a number for instructions and G-code: up to `digits` decimals, no trailing zeros. */
export function fmtNum(n: number, digits = 3): string {
  const s = n.toFixed(digits);
  return s.includes(".") ? s.replace(/0+$/, "").replace(/\.$/, "") : s;
}

/**
 * Fill `{expr}` placeholders in a template ("Tap the {angle}° side by about {amount} mm",
 * "G0 A{angle}"). Each placeholder is an expression over the scope.
 */
export function fillTemplate(tpl: string, scope: Scope, digits = 3): string {
  return tpl.replace(/\{([^{}]+)\}/g, (_m, e: string) => {
    const name = e.trim();
    const d = name === "angle" ? 1 : digits;
    return fmtNum(evaluate(name, scope), d);
  });
}

/** Placeholders of a template, for validation. */
export function templateExprs(tpl: string): string[] {
  return [...tpl.matchAll(/\{([^{}]+)\}/g)].map((m) => m[1]!.trim());
}
