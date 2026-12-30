/**
 * Step editor model: pure operations on a Process (add, move, duplicate, delete steps; edit
 * setups), quick local checks before saving, and mapping the server's plain-words problems back
 * to the step they belong to. No React, no store: unit-tested in packages/web/test.
 */
import { stepInText, type ExpectedFeature, type Op, type OpKind, type PlanInput, type Process, type Requirement, type Setup, type WcsSlot } from "@spindlemate/protocol";
import { routineInfo } from "./routines.ts";

export const WCS_SLOTS: readonly WcsSlot[] = ["G54", "G55", "G56", "G57", "G58", "G59"];

export const KIND_ORDER: readonly OpKind[] = ["cut", "probe", "manual", "measure", "adjust", "align", "check"];

/** The kind picker, in plain words. */
export const KIND_INFO: Record<OpKind, { label: string; short: string; hint: string }> = {
  cut: { label: "Run a G-code file", short: "Cut", hint: "Cut with one of this Part's files. You press Start." },
  probe: { label: "Probe", short: "Probe", hint: "Touch off with the probe and keep the numbers for later steps." },
  manual: { label: "Checklist (you do it)", short: "Checklist", hint: "Things you do by hand: clamp, flip, deburr." },
  measure: { label: "Measure (you type a value)", short: "Measure", hint: "Calipers or micrometer, checked against a tolerance." },
  adjust: { label: "Change an offset", short: "Offset", hint: "Work out an offset from earlier numbers; you approve it." },
  align: { label: "Align (iterative)", short: "Align", hint: "Measure, nudge, measure again until it runs true." },
  check: { label: "Check (yes/no)", short: "Check", hint: "A yes/no question before the run goes on." },
};

// ---------------------------------------------------------------------------
// Ids and new things
// ---------------------------------------------------------------------------

/** op10, op20, … : ten past the highest numbered id, never one in use. */
export function nextOpId(ops: readonly Op[]): string {
  let max = 0;
  for (const o of ops) {
    const m = /^op_?(\d+)$/i.exec(o.id);
    if (m) max = Math.max(max, Number(m[1]));
  }
  let n = (Math.floor(max / 10) + 1) * 10;
  const used = new Set(ops.map((o) => o.id));
  while (used.has(`op${n}`)) n += 10;
  return `op${n}`;
}

function basename(path: string): string {
  return path.split("/").pop() ?? path;
}

export function blankFeature(name = "size"): ExpectedFeature {
  return { name, where: "", nominal: 0, tolMinus: 0.05, tolPlus: 0.05, unit: "mm" };
}

/** A new step of a kind, with sensible starting values (empty where only the person knows). */
export function newOp(kind: OpKind, id: string, setup: Setup | undefined, gcodeFiles: readonly string[]): Op {
  // the label is the step's number, set when it's placed (withStepLabels)
  const base = { id, label: "", setupId: setup?.id, requires: [] as Requirement[], passIf: [], notes: undefined };
  switch (kind) {
    case "cut": {
      const file = gcodeFiles[0] ?? "";
      return { ...base, kind, title: file ? `Run ${basename(file)}` : "Run a file", file, segment: undefined, expect: [], requires: [{ kind: "idle" }, { kind: "homed" }] };
    }
    case "probe":
      return { ...base, kind, title: "Probe the top", routine: "probeZ", params: { maxDepth: 20 }, plan: undefined, outputs: {}, requires: [{ kind: "idle" }, { kind: "homed" }, { kind: "probe_registered", probe: "3d" }] };
    case "manual":
      return { ...base, kind, title: "Checklist", checklist: [""] };
    case "measure":
      return { ...base, kind, title: "Measure", features: [blankFeature()] };
    case "adjust":
      return { ...base, kind, title: "Change an offset", changes: [{ target: `${setup?.wcs ?? "G54"}.Z`, expr: "", label: `${setup?.wcs ?? "G54"}.Z` }] };
    case "align":
      return {
        ...base,
        kind,
        title: "Chuck the bar straight",
        measure: { routine: "rotaryRunout", params: { maxDepth: 20 }, plan: undefined },
        error: { magnitude: "0.5 * sqrt((h0 - h180)^2 + (h90 - h270)^2)", angleDeg: "deg(atan2(h90 - h270, h0 - h180))", unit: "mm" },
        instruction: "High side is at A {angle}°: tap it down by about {magnitude} mm, then measure again.",
        present: "G0 A{angle}",
        maxRounds: 6,
        passIf: [{ label: "runout ≤ 0.05 mm", expr: "magnitude <= 0.05" }],
        requires: [{ kind: "idle" }, { kind: "homed" }, { kind: "probe_registered", probe: "3d" }],
      };
    case "check":
      return { ...base, kind, title: "Check", question: "", method: "human" };
  }
}

/** An unsaved process with one setup and no steps ("Start from scratch"). */
export function emptyProcess(partId: string, name: string): Process {
  return { id: `${partId}:main`, partId, name, version: 0, setups: [newSetup([])], ops: [] };
}

export function newSetup(existing: readonly Setup[]): Setup {
  const used = new Set(existing.map((s) => s.wcs));
  const wcs = WCS_SLOTS.find((w) => !used.has(w)) ?? "G54";
  const ids = new Set(existing.map((s) => s.id));
  let n = existing.length + 1;
  while (ids.has(`setup${n}`)) n++;
  return { id: `setup${n}`, name: `Setup ${n}`, fixtureId: undefined, wcs, stock: undefined, clearanceZ: undefined, model: undefined };
}

// ---------------------------------------------------------------------------
// Grouping: contiguous runs of the same setup, in process order (that's the run order)
// ---------------------------------------------------------------------------

export interface StepGroup {
  /** undefined: steps in no setup (bench work). */
  setup: Setup | undefined;
  setupId: string | undefined;
  items: { op: Op; index: number }[];
}

/** Steps as setup cards. Setups with no steps get an empty card after the others. */
export function groupSteps(p: Process): StepGroup[] {
  const byId = new Map(p.setups.map((s) => [s.id, s] as const));
  const groups: StepGroup[] = [];
  p.ops.forEach((op, index) => {
    const last = groups[groups.length - 1];
    if (last && last.setupId === op.setupId) last.items.push({ op, index });
    else groups.push({ setup: op.setupId !== undefined ? byId.get(op.setupId) : undefined, setupId: op.setupId, items: [{ op, index }] });
  });
  const shown = new Set(groups.map((g) => g.setupId));
  for (const s of p.setups) if (!shown.has(s.id)) groups.push({ setup: s, setupId: s.id, items: [] });
  return groups;
}

// ---------------------------------------------------------------------------
// Step operations (return a new Process; the input is never changed)
// ---------------------------------------------------------------------------

/** Insert a step at the end of its setup's last group (or at `at`, or at the end). */
export function addOp(p: Process, op: Op, at?: number): Process {
  let index = at ?? p.ops.length;
  if (at === undefined) {
    for (let i = p.ops.length - 1; i >= 0; i--) {
      if (p.ops[i]?.setupId === op.setupId) {
        index = i + 1;
        break;
      }
    }
  }
  const ops = [...p.ops];
  ops.splice(index, 0, op);
  return { ...p, ops };
}

/**
 * Move a step one place up or down. Inside a setup it swaps with its neighbour; at the edge of a
 * setup it joins the next setup instead (same place in the run order, other setup).
 */
export function moveOp(p: Process, index: number, dir: -1 | 1): Process {
  const op = p.ops[index];
  const other = p.ops[index + dir];
  if (!op || !other) return p;
  const ops = [...p.ops];
  if (other.setupId === op.setupId) {
    ops[index] = other;
    ops[index + dir] = op;
  } else {
    ops[index] = { ...op, setupId: other.setupId };
  }
  return { ...p, ops };
}

/** Drag and drop: move a step to `to` (an index in the list without it), into `setupId`. */
export function moveOpTo(p: Process, from: number, to: number, setupId: string | undefined): Process {
  const op = p.ops[from];
  if (!op) return p;
  const ops = p.ops.filter((_, i) => i !== from);
  ops.splice(Math.max(0, Math.min(to, ops.length)), 0, { ...op, setupId });
  return { ...p, ops };
}

export function duplicateOp(p: Process, index: number): Process {
  const op = p.ops[index];
  if (!op) return p;
  const id = nextOpId(p.ops);
  const copy: Op = { ...structuredClone(op), id, savedLabel: undefined, title: `${op.title} (copy)` };
  const ops = [...p.ops];
  ops.splice(index + 1, 0, copy);
  return { ...p, ops };
}

/** Delete a step, and drop "needs step X to pass" requirements that pointed at it. */
export function deleteOp(p: Process, index: number): Process {
  const op = p.ops[index];
  if (!op) return p;
  const ops = p.ops.filter((_, i) => i !== index).map((o) => (o.requires.some((r) => r.kind === "op_passed" && r.op === op.id) ? { ...o, requires: o.requires.filter((r) => !(r.kind === "op_passed" && r.op === op.id)) } : o));
  return { ...p, ops };
}

export function replaceOp(p: Process, index: number, op: Op): Process {
  if (!p.ops[index]) return p;
  return { ...p, ops: p.ops.map((o, i) => (i === index ? op : o)) };
}

/** Change a step's kind, keeping its id, title, setup, requirements and checks. */
export function changeKind(op: Op, kind: OpKind, setup: Setup | undefined, gcodeFiles: readonly string[]): Op {
  if (op.kind === kind) return op;
  const fresh = newOp(kind, op.id, setup, gcodeFiles);
  return { ...fresh, label: op.label, savedLabel: op.savedLabel, title: op.title, setupId: op.setupId, requires: op.requires, passIf: op.passIf, notes: op.notes } as Op;
}

// ---------------------------------------------------------------------------
// Setups
// ---------------------------------------------------------------------------

export function addSetup(p: Process): Process {
  return { ...p, setups: [...p.setups, newSetup(p.setups)] };
}

export function replaceSetup(p: Process, index: number, s: Setup): Process {
  const old = p.setups[index];
  if (!old) return p;
  const setups = p.setups.map((x, i) => (i === index ? s : x));
  // keep steps attached if the id changed
  const ops = old.id === s.id ? p.ops : p.ops.map((o) => (o.setupId === old.id ? { ...o, setupId: s.id } : o));
  return { ...p, setups, ops };
}

/** Remove a setup. Its steps stay, outside any setup. */
export function removeSetup(p: Process, index: number): Process {
  const s = p.setups[index];
  if (!s) return p;
  return { ...p, setups: p.setups.filter((_, i) => i !== index), ops: p.ops.map((o) => (o.setupId === s.id ? { ...o, setupId: undefined } : o)) };
}

// The shared-WCS rule, as the server enforces it (server projects/process.ts sharedWcsIssues):
// setups may share a slot only if each later setup zeroes it (a probe or offset step of that
// setup writes the slot) before its first cut; otherwise it would cut on the earlier zero.

/** An inline plan stores into `slot` (G10 L20 P0 while it is active, or G10 L20 Pn naming it). */
function planWritesWcs(plan: PlanInput, slot: WcsSlot, setupSlot: WcsSlot): boolean {
  let active: string = setupSlot;
  for (const step of plan.steps)
    for (const line of step.gcode) {
      const code = line.replace(/\([^)]*\)/g, " ").replace(/;.*$/, "").toUpperCase();
      const sel = /\bG\s*0*(5[4-9])(?![.\d])/.exec(code);
      if (/\bG\s*0*10(?![.\d])/.test(code) && /\bL\s*20(?![.\d])/.test(code)) {
        const n = Number(/\bP\s*(\d+)/.exec(code)?.[1] ?? 0);
        if ((n === 0 ? active : WCS_SLOTS[n - 1]) === slot) return true;
      } else if (sel) active = `G${sel[1]}`;
    }
  return false;
}

/** A probe or offset step writes `slot` ("wcs" in a target means its setup's slot). */
export function opZeroesWcs(op: Op, slot: WcsSlot): boolean {
  if (op.kind === "probe") {
    const z = op.params?.["zeroWcs"];
    if (typeof z === "string" && (z.toUpperCase() === slot || z.toLowerCase() === "wcs")) return true;
    return op.plan !== undefined && planWritesWcs(op.plan, slot, slot);
  }
  if (op.kind === "adjust")
    return op.changes.some((c) => {
      const m = /^(?:set:)?(G5[4-9]|wcs)\.[XYZ]$/i.exec(c.target.trim());
      return m !== null && (m[1]?.toLowerCase() === "wcs" || m[1]?.toUpperCase() === slot);
    });
  return false;
}

export interface SharedWcs {
  setupId: string;
  wcs: WcsSlot;
  /** The earlier setup on the same slot. */
  owner: string;
  /** This setup zeroes the slot itself before cutting (allowed). */
  zeroed: boolean;
  /** Its first cut, when it doesn't zero first. */
  cut: string | undefined;
}

/** Each later setup on a slot another setup already uses, and whether it zeroes it before cutting. */
export function sharedWcs(p: Process): SharedWcs[] {
  const first = new Map<WcsSlot, Setup>();
  const out: SharedWcs[] = [];
  for (const s of p.setups) {
    const owner = first.get(s.wcs);
    if (!owner) {
      first.set(s.wcs, s);
      continue;
    }
    let zeroed = false;
    let cut: string | undefined;
    for (const op of p.ops) {
      if (op.setupId !== s.id) continue;
      if (op.kind === "cut") {
        cut = op.title;
        break;
      }
      if (opZeroesWcs(op, s.wcs)) {
        zeroed = true;
        break;
      }
    }
    out.push({ setupId: s.id, wcs: s.wcs, owner: owner.name, zeroed, cut });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Values a step can use (the expression helper)
// ---------------------------------------------------------------------------

export interface ValueRef {
  /** What to type: "op40.top_z" (earlier step) or "magnitude" (this step's own). */
  ref: string;
  /** Plain words: "top Z · A4, Probe the bar axis". */
  what: string;
}

/** Names a step produces once it has run (captures, outputs, measurements). */
export function valuesOf(op: Op): { name: string; what: string }[] {
  switch (op.kind) {
    case "probe": {
      const caps = op.plan ? op.plan.steps.flatMap((s) => (s.capture ? [{ name: s.capture.name, what: `captured by "${s.description}"` }] : [])) : (routineInfo(op.routine)?.captures ?? []);
      return [...caps, ...Object.keys(op.outputs).map((k) => ({ name: k, what: "output" }))];
    }
    case "measure":
      return op.features.map((f) => ({ name: f.name, what: f.where ? `measured: ${f.where}` : "measured" }));
    case "align":
      return [
        { name: "magnitude", what: "the last round's error" },
        ...(op.error.angleDeg ? [{ name: "angle", what: "the last round's high-side angle" }] : []),
      ];
    case "check":
      return [{ name: "ok", what: "1 when answered yes" }];
    default:
      return [];
  }
}

/** Values from steps before `index`, as `opId.name`. */
export function earlierValues(p: Process, index: number): ValueRef[] {
  const out: ValueRef[] = [];
  p.ops.slice(0, Math.max(0, index)).forEach((op, i) => {
    for (const v of valuesOf(op)) out.push({ ref: `${op.id}.${v.name}`, what: `${v.what} · ${stepInText(op.label || `Step ${i + 1}`)}, ${op.title || op.id}` });
  });
  return out;
}

/** Names a step can use in its own outputs / error / pass-if checks, before they're stored. */
export function ownValues(op: Op): ValueRef[] {
  if (op.kind === "probe") {
    const caps = op.plan ? op.plan.steps.flatMap((s) => (s.capture ? [s.capture.name] : [])) : (routineInfo(op.routine)?.captures.map((c) => c.name) ?? []);
    return [...caps, ...Object.keys(op.outputs)].map((n) => ({ ref: n, what: "this step" }));
  }
  if (op.kind === "align") {
    const caps = op.measure.plan ? op.measure.plan.steps.flatMap((s) => (s.capture ? [s.capture.name] : [])) : (routineInfo(op.measure.routine)?.captures.map((c) => c.name) ?? []);
    return [...caps, "magnitude", ...(op.error.angleDeg ? ["angle"] : [])].map((n) => ({ ref: n, what: "this step" }));
  }
  return valuesOf(op).map((v) => ({ ref: v.name, what: "this step" }));
}

/** The `opId.name` references in an expression (for the readable rendering). */
export function exprRefs(src: string): { op: string; name: string; start: number; end: number }[] {
  return [...src.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\.([A-Za-z_][A-Za-z0-9_]*)\b/g)].map((m) => ({ op: m[1] ?? "", name: m[2] ?? "", start: m.index ?? 0, end: (m.index ?? 0) + m[0].length }));
}

// ---------------------------------------------------------------------------
// Problems
// ---------------------------------------------------------------------------

export interface Problems {
  /** By op id. */
  ops: Record<string, string[]>;
  /** By setup id. */
  setups: Record<string, string[]>;
  /** Not tied to a step or setup. */
  general: string[];
}

export const NO_PROBLEMS: Problems = { ops: {}, setups: {}, general: [] };

export function problemCount(p: Problems): number {
  return Object.values(p.ops).reduce((n, l) => n + l.length, 0) + Object.values(p.setups).reduce((n, l) => n + l.length, 0) + p.general.length;
}

function push(map: Record<string, string[]>, key: string, msg: string): void {
  (map[key] ??= []).push(msg);
}

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Quick checks before sending (the server checks everything again, including expressions).
 * Catches what the forms leave empty, so the person sees it next to the step at once.
 */
export function localProblems(p: Process, gcodeFiles: readonly string[] | undefined): Problems {
  const out: Problems = { ops: {}, setups: {}, general: [] };
  if (p.ops.length === 0) out.general.push("Add at least one step before saving.");
  if (p.name.trim() === "") out.general.push("Give the process a name.");
  for (const c of sharedWcs(p)) if (!c.zeroed) push(out.setups, c.setupId, sharedWcsText(c));
  const files = gcodeFiles ? new Set(gcodeFiles) : undefined;
  const ids = new Set<string>();
  for (const op of p.ops) {
    const add = (m: string) => push(out.ops, op.id, m);
    if (ids.has(op.id)) add(`Another step already has the id "${op.id}".`);
    ids.add(op.id);
    if (op.title.trim() === "") add("Give the step a short name.");
    switch (op.kind) {
      case "cut":
        if (op.file === "") add("Pick a G-code file.");
        else if (files && !files.has(op.file)) add(`"${op.file}" isn't one of this Part's G-code files.`);
        break;
      case "probe": {
        if (!op.routine && !op.plan) add("Pick a probe routine or add your own probe moves.");
        if (op.plan && op.plan.steps.length === 0) add("Add at least one probe move.");
        const info = routineInfo(op.routine);
        for (const prm of info?.params ?? []) if (prm.required && (op.params?.[prm.key] === undefined || op.params[prm.key] === "")) add(`Set "${prm.label}" for the routine.`);
        for (const [k, v] of Object.entries(op.outputs)) {
          if (!IDENT.test(k)) add(`The output name "${k}" can't be used in expressions: letters, digits and _ only.`);
          if (v.trim() === "") add(`Write the expression for the output "${k}".`);
        }
        break;
      }
      case "manual":
        if (op.checklist.length === 0) add("Add at least one checklist item.");
        op.checklist.forEach((c, i) => c.trim() === "" && add(`Checklist item ${i + 1} is empty.`));
        break;
      case "measure":
        if (op.features.length === 0) add("Add at least one thing to measure.");
        for (const f of op.features) if (!IDENT.test(f.name)) add(`The measurement name "${f.name}" can't be used in expressions: letters, digits and _, starting with a letter.`);
        break;
      case "adjust":
        if (op.changes.length === 0) add("Add at least one offset change.");
        for (const c of op.changes) {
          if (c.target.trim() === "") add("Name the offset to change, like G54.Z.");
          if (c.expr.trim() === "") add(`Write how to work out ${c.target || "the change"}.`);
        }
        break;
      case "align":
        if (op.instruction.trim() === "") add("Write what to tell the person each round.");
        if (op.error.magnitude.trim() === "") add("Write how to work out the error.");
        for (const prm of routineInfo(op.measure.routine)?.params ?? []) if (prm.required && (op.measure.params?.[prm.key] === undefined || op.measure.params[prm.key] === "")) add(`Set "${prm.label}" for the measuring routine.`);
        break;
      case "check":
        if (op.question.trim() === "") add("Write the yes/no question.");
        break;
    }
    for (const g of op.passIf) if (g.expr.trim() === "") add("A pass-if check is empty.");
  }
  return out;
}

/** The server's words for a setup that cuts on another setup's zero. */
export function sharedWcsText(c: SharedWcs): string {
  return `Shares ${c.wcs} with ${c.owner} but never zeroes it${c.cut ? ` before '${c.cut}'` : ""}. Add a probe step in this setup before it cuts, or give it its own WCS.`;
}

const ISSUE_LINE = /^(Step|Setup) (\d+)(?: \(([^)\s]+)\))?(?: "(?:[^"\\]|\\.)*")?: (.+)$/;

/**
 * Map the server's problem lines (`Step 3 (op30) "Probe the top": …`, `Setup 2 (setup2): …`,
 * `Process: …`) back to steps and setups, by id first and step number second.
 */
export function parseServerProblems(body: string, p: Process): Problems {
  const out: Problems = { ops: {}, setups: {}, general: [] };
  for (const raw of body.split("\n")) {
    const line = raw.replace(/^-\s+/, "").trim();
    if (!line) continue;
    const shared = /^setups: (.+)$/.exec(line);
    if (shared) {
      const rest = shared[1] ?? "";
      const s = [...p.setups].sort((a, b) => b.name.length - a.name.length).find((x) => rest.startsWith(`${x.name} `));
      if (s) push(out.setups, s.id, rest);
      else out.general.push(rest);
      continue;
    }
    const m = ISSUE_LINE.exec(line);
    if (!m) {
      out.general.push(line.replace(/^Process: /, ""));
      continue;
    }
    const [, kind, num, id, text = ""] = m;
    const n = Number(num) - 1;
    if (kind === "Step") {
      const op = (id !== undefined ? p.ops.find((o) => o.id === id) : undefined) ?? p.ops[n];
      if (op) push(out.ops, op.id, text);
      else out.general.push(line);
    } else {
      const s = (id !== undefined ? p.setups.find((x) => x.id === id) : undefined) ?? p.setups[n];
      if (s) push(out.setups, s.id, text);
      else out.general.push(line);
    }
  }
  return out;
}

export function mergeProblems(a: Problems, b: Problems): Problems {
  const ops: Record<string, string[]> = { ...a.ops };
  for (const [k, v] of Object.entries(b.ops)) ops[k] = [...(ops[k] ?? []), ...v];
  const setups: Record<string, string[]> = { ...a.setups };
  for (const [k, v] of Object.entries(b.setups)) setups[k] = [...(setups[k] ?? []), ...v];
  return { ops, setups, general: [...a.general, ...b.general] };
}

// ---------------------------------------------------------------------------
// Plain words for a step (row detail, requirements)
// ---------------------------------------------------------------------------

export function fmtNum(n: number, digits = 3): string {
  const s = n.toFixed(digits);
  return s.includes(".") ? s.replace(/0+$/, "").replace(/\.$/, "") : s;
}

export function tolText(f: ExpectedFeature): string {
  return f.tolMinus === f.tolPlus ? `± ${fmtNum(f.tolPlus)}` : `+${fmtNum(f.tolPlus)} / -${fmtNum(f.tolMinus)}`;
}

/** One line under the step title: what it runs or asks. */
export function opDetail(op: Op): string {
  switch (op.kind) {
    case "cut":
      return op.file ? `${op.file}${op.segment ? ` · lines ${op.segment.from}–${op.segment.to}` : ""}${op.expect.length ? ` · then ${op.expect.map((f) => f.name).join(", ")}` : ""}` : "no file picked";
    case "probe":
      return op.plan ? `${op.plan.steps.length} probe move${op.plan.steps.length === 1 ? "" : "s"}${Object.keys(op.outputs).length ? ` → ${Object.keys(op.outputs).join(", ")}` : ""}` : `${routineInfo(op.routine)?.label ?? op.routine ?? "no routine"}${Object.keys(op.outputs).length ? ` → ${Object.keys(op.outputs).join(", ")}` : ""}`;
    case "manual":
      return op.checklist.filter((c) => c.trim()).join(" · ") || "empty checklist";
    case "measure":
      return op.features.map((f) => `${f.where || f.name} ${fmtNum(f.nominal)} ${tolText(f)}${f.unit === "deg" ? "°" : ""}`).join(" · ");
    case "adjust":
      return op.changes.map((c) => `${c.target} ← ${c.expr || "?"}`).join(" · ");
    case "align":
      return `until ${op.passIf.map((g) => g.label).join(", ") || "you stop"} · up to ${op.maxRounds} rounds`;
    case "check":
      return op.question || "no question yet";
  }
}

export function requirementText(r: Requirement, ops: readonly Op[]): string {
  switch (r.kind) {
    case "idle":
      return "Machine idle";
    case "homed":
      return "Homed";
    case "preflight_passed":
      return "Preflight passed";
    case "tool":
      return `T${r.tool} in the spindle`;
    case "probe_registered":
      return `${r.probe === "3d" ? "3D probe" : "Wired probe"} registered`;
    case "wcs_active":
      return `${r.wcs} active`;
    case "op_passed": {
      const i = ops.findIndex((o) => o.id === r.op);
      return i >= 0 ? `${ops[i]?.label || `Step ${i + 1}`} (${ops[i]?.title ?? r.op}) passed` : `${r.op} passed`;
    }
  }
}

/** Same content? (Dirty check for the editor.) */
export function sameProcess(a: Process | undefined, b: Process | undefined): boolean {
  if (!a || !b) return a === b;
  const strip = (p: Process) => JSON.stringify({ ...p, version: 0 });
  return strip(a) === strip(b);
}
