/**
 * Heuristic drafter for a scanned repo/folder (M3): README section + G-code files -> setups and ops.
 *
 * With a README process section, its lines are the backbone, read in order:
 * - a file mention (full name, stem, or a unique part of it with a digit, e.g. "op1") becomes a
 *   cut op (or a probe op for a probing-only file);
 * - "flip / turn over / re-clamp / setup 2 / side B" starts a new setup; "clamp / vise / load"
 *   becomes the setup's manual load step;
 * - "touch off the top" with no probe file becomes a Z-probe routine (guessed depth);
 * - "should be N / expect N" becomes a measure op; "lower Z by half of what's over" an adjust op
 *   worked out from that measurement (a question when it can't tell how much);
 * - "swap to the drill" is a note on the cut; "deburr, bag" a bench checklist.
 * Without a usable README: files in natural name order, split into setups by op1/op2, setup1/2,
 * side-a/b names or by WCS, each with a guessed load step. Probe files go first in their setup.
 */
import type { DraftOp, Op, ProcessDraft, Requirement, Setup, SourceRef, WcsSlot } from "@mc/protocol";
import { IDLE_HOMED, addSharedWcsQuestions, adjustOp, cutOp, dop, manualOp, measureOp, newCtx, newDraftId, probePlanOp, probeZOp, setup, short, src, type Drafted } from "./draftModel.js";
import { basename, fmt, naturalCompare, stem } from "./gcodeText.js";
import { probeFileToPlan } from "./probePlan.js";
import { summaryOf, type FileDetail, type PartScan, type ReadmeSection } from "./scan.js";

const SETUP_CUE = /\b(flip(?:ped|s)?|turn (?:it |the part )?over|re-?clamp|second side|other side|side\s*b\b|setup\s*(?:[2-9]|two|three)\b)/i;
const LOAD_CUE = /\b(clamp|vise|vice|load|fixture|mount|parallels|chuck|jig|tap it down)\b/i;
const PROBE_START = /^(?:then\s+|and\s+|now\s+)?(probe|touch(?:es)? off|find (?:the )?(?:top|corner|edge|z)|re-?zero|zero|set (?:the )?zero)\b/i;
const TOUCH_OFF = /\btouch(?:es)? off\b/i;
const MEASURE = /\b(?:should be|expect(?:ed)?|measures?(?: it)?(?: to be)?|target(?: is)?|nominal(?: is)?|aim for)\b\D{0,20}?([+-]?\d+(?:\.\d+)?)/i;
const TOL = /(?:±|\+\/-|\+-)\s*(\d*\.?\d+)|\bwithin\s+(\d*\.?\d+)/i;
const TOOLCHANGE = /\b(swap|change (?:the )?tool|tool change|switch to (?:the )?\w+|put in (?:the )?\w+|change to (?:the )?\w+)\b/i;
const BENCH = /\b(deburr|bag|clean (?:it|up|the part)|inspect|label|pack|polish|wash|break (?:the )?edges)\b/i;
const ADJUST = /\b(lower|raise|drop|lift|bring (?:it )?(?:down|up)|shift|move)\s+(?:the\s+)?(?:([xyz])\b(?:\s*zero)?|zero|offset)[^.;]*?\bby\s+([^.;,]+)/i;
const FEATURES: [RegExp, string][] = [
  [/\bthick(?:ness)?\b/i, "thickness"],
  [/\bwid(?:th|e)\b/i, "width"],
  [/\bdiam(?:eter)?\b|Ø/i, "diameter"],
  [/\bdep(?:th)\b|\bdeep\b/i, "depth"],
  [/\blength\b|\blong\b/i, "length"],
  [/\bheight\b|\btall\b/i, "height"],
];
const FIXTURE_WORDS: [RegExp, string, string | undefined][] = [
  [/\bflip/i, "Flipped", undefined],
  [/\bturn (?:it |the part )?over|other side|second side|side\s*b/i, "Side B", undefined],
  [/\bvi[sc]e\b/i, "Vise", "vise"],
  [/\bparallels\b/i, "Parallels", undefined],
  [/\bchuck|rotary|4th/i, "Rotary", "rotary"],
  [/\bfixture|\bjig\b/i, "Fixture", "fixture"],
  [/\bre-?clamp/i, "Re-clamped", undefined],
];

interface Cue {
  at: number;
  kind: "file" | "load" | "setup" | "probe" | "measure" | "adjust" | "toolchange" | "bench";
  path?: string;
  m?: RegExpExecArray;
}

const capFirst = (s: string) => (s ? s[0]!.toUpperCase() + s.slice(1) : s);
const clean = (s: string) =>
  s
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "")
    .replace(/[`*_]/g, "")
    .replace(/\s+/g, " ")
    .trim();

/** Clauses with their start offsets (split on . ; , ! ? and "then"). */
function clauses(text: string): { at: number; text: string }[] {
  const out: { at: number; text: string }[] = [];
  const re = /[.;,!?]\s+|\s+then\s+/gi;
  let start = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    out.push({ at: start, text: text.slice(start, m.index).trim() });
    start = m.index + m[0].length;
  }
  out.push({ at: start, text: text.slice(start).replace(/[.!?]+$/, "").trim() });
  return out.filter((c) => c.text);
}

/** The clause around `at` (split on . ; , and "then"). */
function clauseAt(text: string, at: number): string {
  const re = /[.;,!?]\s+|\s+then\s+|\s*\(\s*|\s*\)\s*/gi;
  let start = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    if (m.index >= at) return text.slice(start, m.index).trim();
    start = m.index + m[0].length;
  }
  return text.slice(start).replace(/[.!?]+$/, "").trim();
}

function titleOf(clause: string): string {
  clause = clause.replace(/\s*\([^)]*\)?/g, "").trim();
  const words = clause.split(/\s+/);
  return capFirst((words.length > 9 ? words.slice(0, 9).join(" ") : clause).replace(/[.:;,]+$/, ""));
}

/** A step title from a file's description: its first clause, cut before "that/which/so…" when long. */
function descTitle(desc: string): string {
  let t = desc.replace(/[.!?]+$/, "").trim();
  const clause = t.split(/\s*[,;:]\s+/)[0] ?? t;
  if (clause.split(/\s+/).length >= 3) t = clause;
  const cut = /\s+(that|which|so that|because|where|when|while|copied|for restarting)\b/i.exec(t);
  if (cut && t.slice(0, cut.index).split(/\s+/).length >= 3) t = t.slice(0, cut.index);
  return titleOf(t);
}

/** Names a README might use for a file: the full name, the stem, and unique parts with a digit. */
function aliases(paths: string[]): Map<string, string[]> {
  const tokens = new Map(paths.map((p) => [p, stem(p).toLowerCase().split(/[-_. ]+/).filter(Boolean)]));
  const out = new Map<string, string[]>();
  for (const p of paths) {
    const t = tokens.get(p)!;
    const a = new Set([basename(p).toLowerCase(), stem(p).toLowerCase()]);
    for (let i = 0; i < t.length; i++)
      for (let j = i + 1; j <= t.length; j++) {
        const part = t.slice(i, j);
        const joined = stem(p).toLowerCase().split(/[-_. ]+/).slice(i, j).join("-");
        if (part.length === 1 && !/\d/.test(part[0]!)) continue; // single plain words ("face") are too common
        if (j - i === t.length) continue;
        const unique = paths.every((q) => q === p || !tokens.get(q)!.join("-").includes(part.join("-")));
        if (unique) {
          a.add(joined);
          a.add(part.join("_"));
        }
      }
    out.set(p, [...a].sort((x, y) => y.length - x.length));
  }
  return out;
}

function mentions(line: string, al: Map<string, string[]>): { path: string; at: number }[] {
  const low = line.toLowerCase();
  const found: { path: string; at: number; len: number }[] = [];
  for (const [path, names] of al)
    for (const n of names) {
      const re = new RegExp(`(?<![\\w-])${n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`, "i");
      const m = re.exec(low);
      if (m) {
        found.push({ path, at: m.index, len: n.length });
        break;
      }
    }
  // Drop a mention inside a longer one (op2 inside op2-face).
  return found.filter((f) => !found.some((g) => g !== f && g.at <= f.at && g.at + g.len >= f.at + f.len && g.len > f.len)).sort((a, b) => a.at - b.at);
}

/** Blank out file mentions (same length, so offsets still line up). */
function maskMentions(text: string, ments: { path: string; at: number }[], al: Map<string, string[]>): string {
  let out = text;
  const low = text.toLowerCase();
  for (const m of ments) {
    const name = (al.get(m.path) ?? []).find((n) => low.startsWith(n, m.at));
    if (name) out = out.slice(0, m.at) + " ".repeat(name.length) + out.slice(m.at + name.length);
  }
  return out;
}

function fileWcs(d: FileDetail | undefined): WcsSlot {
  if (!d) return "G54";
  return d.kind === "probe-gcode" ? (d.stores[0] ?? d.selects[0] ?? "G54") : (d.selects[0] ?? "G54");
}

function cutTitle(d: FileDetail | undefined, path: string): string {
  const tp = d?.header?.toolpaths ?? [];
  if (tp.length) {
    const names = [...new Map(tp.map((t) => t.name.replace(/^\[T\d+\]\s*/i, "").trim()).filter(Boolean).map((n) => [n.toLowerCase(), n])).values()];
    const lower = names.map((n, i) => (i === 0 ? capFirst(n) : n.toLowerCase()));
    return lower.length === 1 ? lower[0]! : `${lower.slice(0, -1).join(", ")} and ${lower[lower.length - 1]}`;
  }
  if (d?.header?.description) return descTitle(d.header.description.value);
  return nameTitle(path, []);
}

/** "bracket-op1-face-profile.nc" -> "Face and profile" (drops the common prefix and op/setup words). */
export function nameTitle(path: string, all: string[]): string {
  const common = commonPrefixTokens(all.map((p) => stem(p).toLowerCase().split(/[-_ ]+/)));
  const words = stem(path)
    .toLowerCase()
    .split(/[-_ ]+/)
    .filter((w, i) => w && !(i < common.length && common[i] === w))
    .filter((w) => !/^(op|setup|side|s)\d+$|^(op|setup|side)$|^[ab]$|^v\d+$|^flip(ped)?$|^\d+$/.test(w));
  if (!words.length) return stem(path);
  const t = words.length === 1 ? words[0]! : `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`;
  return capFirst(t);
}

function commonPrefixTokens(lists: string[][]): string[] {
  if (lists.length < 2) return [];
  const out: string[] = [];
  for (let i = 0; ; i++) {
    const w = lists[0]![i];
    if (w === undefined || !lists.every((l) => l[i] === w) || lists.some((l) => l.length <= i + 1)) return out;
    out.push(w);
  }
}

function toolNotes(d: FileDetail | undefined): string | undefined {
  const tools = d?.header?.tools ?? [];
  const desc = (t: (typeof tools)[number]) => `T${t.number}${t.diameter !== undefined ? ` Ø${fmt(t.diameter)}` : ""}${t.type ? ` ${t.type}` : ""}`;
  if (tools.length > 1) return `${desc(tools[0]!)}, then ${tools.slice(1).map(desc).join(", then ")} at a tool-change prompt.`;
  const st = d?.stats?.tools ?? [];
  if (!tools.length && st.length > 1) return `T${st[0]}, then ${st.slice(1).map((t) => `T${t}`).join(", then ")} at a tool-change prompt.`;
  return undefined;
}

function headerRefs(d: FileDetail | undefined, path: string): SourceRef[] {
  const h = d?.header;
  if (!h) return [];
  const pick = h.toolpaths[0] ?? h.stock ?? h.description;
  return pick ? [src.header(path, pick.line, pick.text)] : [];
}

function featureName(text: string, recentCut: string | undefined): { name: string; guess: boolean } {
  const hit = FEATURES.find(([re]) => re.test(text));
  if (hit) return { name: hit[1], guess: false };
  if (recentCut && /\bfac(e|ing)\b/i.test(recentCut)) return { name: "thickness", guess: true };
  return { name: "size", guess: true };
}

function amountExpr(phrase: string, sign: number, measure: { id: string; feature: string; nominal: number } | undefined): string | undefined {
  const p = phrase.toLowerCase().trim();
  const num = /^([+-]?\d*\.?\d+)\s*(mm)?$/.exec(p);
  if (num) return fmt(sign * Math.abs(Number(num[1])), 4);
  if (!measure || !/\b(over|excess|extra|difference|too (thick|big|tall|much)|what'?s left|oversize)\b/.test(p)) return undefined;
  const factor = /\bhalf\b/.test(p) ? " / 2" : /\bthird\b/.test(p) ? " / 3" : /\bquarter\b/.test(p) ? " / 4" : /\btwice\b|\bdouble\b/.test(p) ? " * 2" : "";
  return `${sign < 0 ? "-" : ""}(${measure.id}.${measure.feature} - ${fmt(measure.nominal, 4)})${factor}`;
}

class Builder {
  ops: DraftOp[] = [];
  setups: Setup[] = [];
  /** Setups whose WCS came from a file (not the G54 default yet). */
  wcsKnown = new Set<string>();
  leftOut: string[] = [];
  questions: Drafted["ctx"]["questions"] = {};
  qlist: ProcessDraft["questions"] = [];
  private n = 0;
  pendingToolNote: string | undefined;
  /** README-made probe routines whose zeroWcs is the setup's slot (known only once its files are placed). */
  followSetupWcs = new Set<string>();

  constructor() {
    this.newSetup();
  }

  get cur(): Setup {
    return this.setups[this.setups.length - 1]!;
  }

  nextId(): string {
    this.n += 10;
    return `op${this.n}`;
  }

  newSetup(): Setup {
    const s = setup(`setup${this.setups.length + 1}`, `Setup ${this.setups.length + 1}`, "G54");
    this.setups.push(s);
    return s;
  }

  hasWork(s: Setup): boolean {
    return this.ops.some((o) => o.op.setupId === s.id && (o.op.kind === "cut" || o.op.kind === "probe"));
  }

  add(op: Op, source: SourceRef[], guess = false): Op {
    this.ops.push(dop(op, source, guess));
    return op;
  }

  /** Put a file's WCS on the current setup, or start a new setup when it differs. */
  placeFile(wcs: WcsSlot): void {
    const s = this.cur;
    if (!this.wcsKnown.has(s.id)) {
      s.wcs = wcs;
      this.wcsKnown.add(s.id);
    } else if (s.wcs !== wcs) {
      const n = this.newSetup();
      n.wcs = wcs;
      this.wcsKnown.add(n.id);
    }
  }

  lastProbe(setupId: string): string | undefined {
    return [...this.ops].reverse().find((o) => o.op.setupId === setupId && o.op.kind === "probe")?.op.id;
  }

  cutRequires(): Requirement[] {
    const p = this.lastProbe(this.cur.id);
    return p ? [...IDLE_HOMED, { kind: "op_passed", op: p }] : [...IDLE_HOMED];
  }

  lastMeasure(): { id: string; feature: string; nominal: number } | undefined {
    const m = [...this.ops].reverse().find((o) => o.op.kind === "measure")?.op;
    return m && m.kind === "measure" && m.features[0] ? { id: m.id, feature: m.features[0].name, nominal: m.features[0].nominal } : undefined;
  }

  lastCut(): Op | undefined {
    return [...this.ops].reverse().find((o) => o.op.kind === "cut")?.op;
  }
}

/** Ops for one file (cut, or probe for a probing-only file). */
function fileOp(b: Builder, scan: PartScan, path: string, titleHint: string | undefined, refs: SourceRef[]): Op {
  const d = scan.details[path];
  // Cut files decide the setup's WCS; a probe file may store into spare slots, so it doesn't.
  if (d?.kind !== "probe-gcode") b.placeFile(fileWcs(d));
  const s = b.cur;
  if (d?.kind === "probe-gcode" && d.text) {
    const title = titleHint ?? (d.header?.description ? descTitle(d.header.description.value) : `Probe (${basename(path)})`);
    const conv = probeFileToPlan(d.text, { title, summary: d.header?.description?.value ?? `Converted from ${path}: each motion line is a step, G38 lines record the contact.`, start: s.wcs });
    if (conv) {
      const zero = conv.zeroes.length ? `${conv.zeroes.join(", ")} from ${conv.captures.length} touch${conv.captures.length === 1 ? "" : "es"}` : `${conv.captures.length} touch${conv.captures.length === 1 ? "" : "es"}`;
      return b.add(probePlanOp(b.nextId(), s.id, title, conv.plan, `From ${basename(path)}: ${zero}. The controller checks the probe is registered first and records what it measured.`), [...refs, src.file(path), ...headerRefs(d, path)]);
    }
    return b.add(cutOp(b.nextId(), s.id, title, path, b.cutRequires(), "Probing file too long to turn into a probe step; it runs as a file."), [...refs, src.file(path)]);
  }
  const notes = [toolNotes(d), b.pendingToolNote].filter(Boolean).join(" ") || undefined;
  b.pendingToolNote = undefined;
  return b.add(cutOp(b.nextId(), s.id, cutTitle(d, path), path, b.cutRequires(), notes), [...refs, src.file(path), ...headerRefs(d, path)]);
}

function readmeDraft(b: Builder, scan: PartScan, section: ReadmeSection, files: string[]): Set<string> {
  const al = aliases(files);
  const used = new Set<string>();
  for (const line of section.lines) {
    const raw = line.text;
    if (/^#{1,6}\s/.test(raw)) {
      if (SETUP_CUE.test(raw) && b.hasWork(b.cur)) b.newSetup();
      continue;
    }
    const text = clean(raw);
    if (!text) continue;
    const ref = src.readme(section.path, line.n, text);
    const cues: Cue[] = [];
    const ments = mentions(text, al);
    for (const m of ments) cues.push({ at: m.at, kind: "file", path: m.path });
    const probeFileHere = ments.some((m) => scan.details[m.path]?.kind === "probe-gcode");
    // Cue words inside a file name ("menorah-setup2-rough.nc") are not cues.
    const masked = maskMentions(text, ments, al);
    const setupM = SETUP_CUE.exec(masked);
    const loadM = LOAD_CUE.exec(masked);
    if (setupM) cues.push({ at: setupM.index, kind: "setup" });
    else if (loadM && !probeFileHere) cues.push({ at: loadM.index, kind: "load" });
    // Probe verbs at the start of a clause ("Touch off the top again", "Probe the corner").
    if (!probeFileHere) {
      for (const c of clauses(masked)) {
        if (PROBE_START.test(c.text) || TOUCH_OFF.test(c.text)) {
          cues.push({ at: c.at, kind: "probe" });
          break;
        }
      }
    }
    const meas = MEASURE.exec(masked);
    if (meas) cues.push({ at: meas.index, kind: "measure", m: meas });
    const adj = ADJUST.exec(masked);
    if (adj) cues.push({ at: adj.index, kind: "adjust", m: adj });
    const tc = TOOLCHANGE.exec(masked);
    if (tc) cues.push({ at: tc.index, kind: "toolchange", m: tc });
    const bench = BENCH.exec(masked);
    if (bench && !cues.some((c) => c.kind !== "toolchange")) cues.push({ at: bench.index, kind: "bench" });
    if (!cues.length) continue;
    cues.sort((a, b2) => a.at - b2.at);
    let usedLine = false;
    let manualDone = false;
    let lineCut: Op | undefined;
    for (const c of cues) {
      const clause = clauseAt(text, c.at);
      switch (c.kind) {
        case "setup":
        case "load": {
          if (manualDone) break;
          manualDone = true;
          if (c.kind === "setup" && b.hasWork(b.cur)) b.newSetup();
          b.add(manualOp(b.nextId(), b.cur.id, titleOf(clause), [text.replace(/[.]+$/, "")]), [ref]);
          usedLine = true;
          break;
        }
        case "file": {
          const path = c.path!;
          if (used.has(path) && scan.details[path]?.kind !== "probe-gcode") {
            // Mentioned again (e.g. in a recap): only the first mention makes a step.
            break;
          }
          const first = clauses(text)[0]?.text ?? text;
          const hint = scan.details[path]?.kind === "probe-gcode" && PROBE_START.test(first) && !first.toLowerCase().startsWith(basename(path).toLowerCase()) ? titleOf(first) : undefined;
          const op = fileOp(b, scan, path, hint, [ref]);
          if (op.kind === "cut") lineCut = op;
          used.add(path);
          usedLine = true;
          break;
        }
        case "probe": {
          if (/\bcorner|edge|\bx\b|\by\b/i.test(clause) && !/\btop\b|\bz\b/i.test(clause)) {
            b.add(manualOp(b.nextId(), b.cur.id, titleOf(clause), [`${titleOf(clause)} (Probe → Corner, then set ${b.cur.wcs})`], "No probe file for this; I made it a checklist."), [ref], true);
          } else {
            const op = b.add(probeZOp(b.nextId(), b.cur.id, titleOf(clause), b.cur.wcs, 80, "Z touch at the current XY, then zeroes this setup's WCS Z. The depth (up to 80 mm from clearance) is my guess."), [ref], true);
            b.followSetupWcs.add(op.id);
          }
          usedLine = true;
          break;
        }
        case "measure": {
          const nominal = Number(c.m![1]);
          const tolM = TOL.exec(text);
          const tol = tolM ? Number(tolM[1] ?? tolM[2]) : 0.05;
          const f = featureName(text, b.lastCut()?.title);
          const op = measureOp(b.nextId(), b.cur.id, `Measure ${f.name}`, { name: f.name, where: clause, nominal, tol }, tolM ? undefined : `Tolerance ±${fmt(tol)} is my guess.`);
          b.add(op, [ref], f.guess);
          usedLine = true;
          break;
        }
        case "adjust": {
          const m = c.m!;
          const verb = m[1]!.toLowerCase();
          const axis = (m[2] ?? "z").toUpperCase();
          const sign = /lower|drop|down/.test(verb) ? -1 : 1;
          const meas = b.lastMeasure();
          const expr = amountExpr(m[3]!, sign, meas);
          const id = b.nextId();
          const title = titleOf(clauseAt(text, c.at));
          if (expr !== undefined) {
            const label = `${axis} ${expr.replace(/\bop\w+\./g, "").replace(/-/g, "−")}`;
            b.add(adjustOp(id, b.cur.id, title, `wcs.${axis}`, expr, label, "Shown as a change before it's applied."), [ref]);
          } else {
            b.add(adjustOp(id, b.cur.id, title, `wcs.${axis}`, "0", `${axis} change`, `I couldn't tell how much from "${short(m[3]!, 60)}"; fill in the amount.`), [ref], true);
            const qid = `q-adjust-${id}`;
            b.qlist.push({
              id: qid,
              text: `README line ${line.n} says "${short(text, 90)}". I couldn't tell how much ${axis} should move.`,
              detail: "Keep the step and fill in the amount in the step editor, or leave it out.",
              opIds: [id],
              options: [
                { id: "keep", label: "Keep it, I'll fill in the amount", detail: "It changes nothing until you do." },
                { id: "drop", label: "Leave it out", detail: undefined },
              ],
              recommended: "keep",
              answer: undefined,
            });
            b.questions[qid] = { kind: "adjust_amount", opId: id };
          }
          usedLine = true;
          break;
        }
        case "toolchange": {
          const note = `README: ${clause.replace(/[.]+$/, "")}.`;
          const target = lineCut ?? b.lastCut();
          if (target && target.kind === "cut") {
            const d = b.ops.find((o) => o.op === target)!;
            d.op = { ...target, notes: [target.notes, note].filter(Boolean).join(" ") };
            if (!d.source.some((s) => s.kind === "readme" && s.line === line.n)) d.source.push(ref);
          } else b.pendingToolNote = note;
          usedLine = true;
          break;
        }
        case "bench": {
          const rest = text.slice(c.at).split(/[.;!?](?:\s|$)/)[0] ?? clause;
          const items = rest
            .split(/\s*(?:,|\band\b)\s*/i)
            .map((s) => s.replace(/[.]+$/, "").trim())
            .filter(Boolean);
          const title = items.length > 1 ? capFirst(`${items.slice(0, -1).map((s) => s.toLowerCase()).join(", ")} and ${items[items.length - 1]!.toLowerCase()}`) : titleOf(clause);
          b.add(manualOp(b.nextId(), b.cur.id, title, items.map(capFirst), "Bench work, off the machine."), [ref]);
          usedLine = true;
          break;
        }
      }
    }
    if (usedLine) line.used = true;
  }
  return used;
}

function groupKey(path: string): string | undefined {
  const m = /(?:^|[-_ .])(?:op|setup|side|s)[-_ ]?(\d+|[ab])(?=$|[-_ .])/i.exec(stem(path));
  return m ? m[1]!.toLowerCase() : undefined;
}

function filesDraft(b: Builder, scan: PartScan, files: string[]): void {
  const keys = files.map(groupKey);
  const cuts = files.filter((p) => scan.details[p]?.kind === "gcode");
  const byName = cuts.every((p) => groupKey(p) !== undefined) && new Set(cuts.map(groupKey)).size > 1;
  const groups = new Map<string, string[]>();
  files.forEach((p, i) => {
    const k = byName ? (keys[i] ?? "") : fileWcs(scan.details[p]);
    groups.set(k, [...(groups.get(k) ?? []), p]);
  });
  const ordered = [...groups.keys()].sort((a, c) => (a === "" ? -1 : c === "" ? 1 : naturalCompare(a, c)));
  // Probe files with no group of their own go into the first setup.
  const loose = groups.get("") ?? [];
  const named = ordered.filter((k) => k !== "");
  if (named.length && loose.length) groups.set(named[0]!, [...loose, ...(groups.get(named[0]!) ?? [])]);
  const keysUsed = named.length ? named : ordered;
  keysUsed.forEach((k, gi) => {
    if (gi > 0) b.newSetup();
    const list = (groups.get(k) ?? []).slice().sort((a, c) => {
      const pa = scan.details[a]?.kind === "probe-gcode" ? 0 : 1;
      const pc = scan.details[c]?.kind === "probe-gcode" ? 0 : 1;
      return pa - pc || naturalCompare(a, c);
    });
    for (const p of list) fileOp(b, scan, p, undefined, []);
  });
}

/** Every setup starts with a manual load step; add a guessed one where the README gave none. */
function ensureLoadSteps(b: Builder): void {
  b.setups.forEach((s, i) => {
    const first = b.ops.findIndex((o) => o.op.setupId === s.id);
    if (first >= 0 && b.ops[first]!.op.kind === "manual") return;
    const at = first >= 0 ? first : b.ops.length;
    const fileRef = b.ops.slice(at).find((o) => o.op.setupId === s.id)?.source.filter((r) => r.kind === "file") ?? [];
    const op =
      i === 0
        ? manualOp(`load_${s.id}`, s.id, "Load and clamp the stock", ["Clamp the stock", "Check the tool and probe are the ones the first step needs"])
        : manualOp(`load_${s.id}`, s.id, `Flip or re-clamp the part for setup ${i + 1}`, ["Flip or re-clamp the part", "Check it sits flat and is held"]);
    b.ops.splice(at, 0, dop(op, fileRef, true));
  });
}

function nameSetups(b: Builder): void {
  b.setups.forEach((s, i) => {
    const first = b.ops.find((o) => o.op.setupId === s.id && o.op.kind === "manual" && !o.guess);
    const text = first && first.op.kind === "manual" ? `${first.op.title} ${first.op.checklist.join(" ")}` : "";
    const hit = FIXTURE_WORDS.find(([re]) => re.test(text));
    s.name = `Setup ${i + 1}${hit ? ` · ${hit[1]}` : ""}`;
    s.fixtureId = hit?.[2];
  });
}

/** Renumber op ids op10, op20, … in order (load_* ids too) and fix references. */
function renumber(b: Builder): void {
  const map = new Map<string, string>();
  b.ops.forEach((o, i) => map.set(o.op.id, `op${(i + 1) * 10}`));
  const fix = (s: string) => s.replace(/\b(op\d+|load_setup\d+)\.(?=[A-Za-z_])/g, (m, id: string) => (map.has(id) ? `${map.get(id)}.` : m));
  for (const o of b.ops) {
    const id = map.get(o.op.id)!;
    let op: Op = { ...o.op, id, label: `Op ${id.slice(2)}`, requires: o.op.requires.map((r) => (r.kind === "op_passed" ? { ...r, op: map.get(r.op) ?? r.op } : r)) };
    if (op.kind === "adjust") op = { ...op, changes: op.changes.map((c) => ({ ...c, expr: fix(c.expr) })) };
    o.op = op;
  }
  for (const q of b.qlist) q.opIds = q.opIds.map((id) => map.get(id) ?? id);
  for (const [k, q] of Object.entries(b.questions)) if (q.kind === "adjust_amount") b.questions[k] = { ...q, opId: map.get(q.opId) ?? q.opId };
}

/** Draft a process from a scan (origin repo). */
export function draftFromScan(scan: PartScan, partId: string, name: string = partId): Drafted {
  const b = new Builder();
  const lfs = scan.files.filter((f) => scan.details[f.path]?.lfs && (f.kind === "gcode" || /\.(nc|gcode|ngc|tap)$/i.test(f.path)));
  for (const f of lfs) b.leftOut.push(`${f.path} (in Git LFS, not fetched)`);
  const files = scan.files
    .filter((f) => (f.kind === "gcode" || f.kind === "probe-gcode") && !scan.details[f.path]?.lfs)
    .map((f) => f.path)
    .sort(naturalCompare);
  const section = scan.section && scan.section.how !== "none" ? scan.section : undefined;
  let used = new Set<string>();
  if (section) {
    const al = aliases(files);
    const anyMention = section.lines.some((l) => mentions(clean(l.text), al).length > 0);
    if (anyMention) used = readmeDraft(b, scan, section, files);
  }
  if (used.size === 0) {
    if (section) for (const l of section.lines) l.used = false;
    b.ops = [];
    b.setups = [];
    b.newSetup();
    filesDraft(b, scan, files);
  } else {
    for (const f of files) if (!used.has(f)) b.leftOut.push(`${f} (the README's "${section!.heading ?? "process"}" section doesn't mention it)`);
  }
  // Drop setups that ended up empty, then name them and give each a load step.
  b.setups = b.setups.filter((s) => b.ops.some((o) => o.op.setupId === s.id));
  if (!b.setups.length) b.newSetup();
  for (const o of b.ops) {
    if (o.op.kind !== "probe" || !b.followSetupWcs.has(o.op.id) || !o.op.params) continue;
    const wcs = b.setups.find((x) => x.id === o.op.setupId)?.wcs;
    if (wcs) o.op = { ...o.op, params: { ...o.op.params, zeroWcs: wcs } };
  }
  ensureLoadSteps(b);
  nameSetups(b);
  renumber(b);
  const draft: ProcessDraft = {
    id: newDraftId(),
    origin: { kind: "repo", partId },
    partId,
    name,
    setups: b.setups,
    ops: b.ops,
    questions: b.qlist,
    found: summaryOf(scan),
    timeline: undefined,
    selection: undefined,
    leftOut: b.leftOut,
    createdAt: Date.now(),
  };
  const x: Drafted = { draft, ctx: { ...newCtx(), questions: b.questions } };
  addSharedWcsQuestions(x);
  return x;
}
