/**
 * process.yaml <-> Process, validated with zod, plus SQLite-backed process versions.
 *
 * The YAML form is meant to be written by hand or by a design agent, so it accepts shorthands
 * (requirement strings, `tol:` for symmetric tolerances, `setup:` instead of `setupId`) and fills
 * defaults (labels from ids, empty lists). Saving writes the canonical form back.
 *
 * Versions: a process version is a snapshot of the parsed process plus the part commit and the
 * MD5 of every file its ops use. Any change to either creates version n+1; runs stay pinned to
 * their version (and read files at its commit) until a human adopts a newer one.
 */
import { routineProblem } from "./routineParams.js";
import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import YAML from "yaml";
import { z } from "zod";
import { stepInText, withStepLabels, type ExpectedFeature, type Gate, type Op, type PlanInput, type Process, type ProcessSummary, type Requirement, type Setup, type WcsSlot } from "@spindlemate/protocol";
import { planInputSchema, toPlanInput } from "../copilot/tools.js";
import { parseExpr, refsOf, templateExprs } from "./expr.js";
import { fromModelPlacement, modelPlacementSchema, toModelPlacement } from "./model.js";

/**
 * One problem with a process, in plain words. `where` names the step or setup the way the UI
 * shows it (`Step 3 (op30) "Probe the top"`, `Setup 2 (setup2) "Flipped"`, or `Process`), so the
 * line `${where}: ${text}` reads on its own in a notification, and the editor can map it back to
 * a step by the id in parentheses (or by the step number).
 */
export interface ProcessIssue {
  where: string;
  /** The step the problem is in, when it is in one. */
  opId: string | undefined;
  /** The setup the problem is in, when it is in one. */
  setupId: string | undefined;
  /** Field inside the step or setup ("file", "passIf", "outputs.axis_z", ...), for highlighting. */
  field: string | undefined;
  /** What's wrong and how to fix it. */
  text: string;
}

export function issueLine(i: ProcessIssue): string {
  return `${i.where}: ${i.text}`;
}

export class ProcessError extends Error {
  /** Structured issues (same order as `issues`). */
  readonly details: ProcessIssue[];
  constructor(
    message: string,
    /** One plain-words line per problem (`issueLine` of each detail). */
    readonly issues: string[],
    details?: ProcessIssue[],
  ) {
    super(message);
    this.name = "ProcessError";
    this.details = details ?? issues.map((text) => ({ where: "Process", opId: undefined, setupId: undefined, field: undefined, text }));
  }

  static of(details: ProcessIssue[], what = "process"): ProcessError {
    const lines = details.map(issueLine);
    return new ProcessError(`${what} has ${lines.length} problem${lines.length === 1 ? "" : "s"}:\n${lines.map((s) => `- ${s}`).join("\n")}`, lines, details);
  }
}

function short(s: string, max = 60): string {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

/** `Step 3 (op30) "Probe the top"` (id and title when known). */
export function stepWhere(index: number, id: unknown, title: unknown): string {
  const idPart = typeof id === "string" && id !== "" ? ` (${id})` : "";
  const titlePart = typeof title === "string" && title.trim() !== "" ? ` "${short(title)}"` : "";
  return `Step ${index + 1}${idPart}${titlePart}`;
}

/** `Setup 2 (setup2) "Flipped"` (id and name when known). */
export function setupWhere(index: number, id: unknown, name: unknown): string {
  const idPart = typeof id === "string" && id !== "" ? ` (${id})` : "";
  const namePart = typeof name === "string" && name.trim() !== "" && name !== id ? ` "${short(name)}"` : "";
  return `Setup ${index + 1}${idPart}${namePart}`;
}

// ---------------------------------------------------------------------------
// YAML schema
// ---------------------------------------------------------------------------

const ident = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "must be letters, digits or _ (start with a letter), so expressions can refer to it");
const wcs = z.enum(["G54", "G55", "G56", "G57", "G58", "G59"]);
const vec3 = z.object({ x: z.number(), y: z.number(), z: z.number() });

const stock = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("box"), min: vec3, max: vec3 }),
  z.object({ kind: z.literal("cylinder"), axis: z.enum(["x", "y", "a"]), diameter: z.number().positive(), length: z.number().positive(), origin: vec3 }),
]);

const setupSchema = z.object({
  id: ident,
  name: z.string().optional(),
  wcs,
  fixture: z.string().optional(),
  stock: stock.optional(),
  clearanceZ: z.number().max(0).optional(),
  model: modelPlacementSchema.optional(),
});

const requirementSchema = z.union([
  z.enum(["idle", "homed", "preflight_passed"]),
  z.object({ kind: z.literal("idle") }),
  z.object({ kind: z.literal("homed") }),
  z.object({ kind: z.literal("preflight_passed") }),
  z.object({ kind: z.literal("tool"), tool: z.number().int().min(0) }),
  z.object({ kind: z.literal("probe_registered"), probe: z.enum(["3d", "wired"]) }),
  z.object({ kind: z.literal("wcs_active"), wcs }),
  z.object({ kind: z.literal("op_passed"), op: ident }),
  z.object({ tool: z.number().int().min(0) }).strict(),
  z.object({ probe_registered: z.enum(["3d", "wired"]) }).strict(),
  z.object({ wcs_active: wcs }).strict(),
  z.object({ op_passed: ident }).strict(),
]);

const gateSchema = z.union([z.string().min(1), z.object({ label: z.string().optional(), expr: z.string().min(1) })]);

const featureSchema = z
  .object({
    name: ident,
    where: z.string().optional(),
    nominal: z.number(),
    tol: z.number().min(0).optional(),
    tolMinus: z.number().min(0).optional(),
    tolPlus: z.number().min(0).optional(),
    unit: z.enum(["mm", "deg"]).default("mm"),
  })
  .refine((f) => f.tol !== undefined || (f.tolMinus !== undefined && f.tolPlus !== undefined), { message: "give tol, or both tolMinus and tolPlus" });

const params = z.record(z.string(), z.union([z.number(), z.string()]));

const base = {
  id: ident,
  label: z.string().optional(),
  title: z.string().min(1),
  setup: ident.optional(),
  requires: z.array(requirementSchema).default([]),
  passIf: z.array(gateSchema).default([]),
  notes: z.string().optional(),
  labels: z.record(ident, z.string().min(1)).optional(),
  /** Will sets this step's setup's work origin on these axes (Now bar buttons, and checked before a cut). */
  setsOrigin: z.array(z.enum(["x", "y", "z"])).optional(),
};

const storedSchema = z.object({
  label: z.string().min(1),
  from: z.string().regex(/^G5[4-9](\.[1-3])?\.[XYZAB]$/i, { message: 'give a work origin and axis, like "G59.Z"' }),
});

const opSchema = z.discriminatedUnion("kind", [
  z.object({ ...base, kind: z.literal("cut"), file: z.string().min(1), segment: z.object({ from: z.number().int().min(1), to: z.number().int().min(1) }).optional(), expect: z.array(featureSchema).default([]), stores: z.record(ident, storedSchema).optional() }),
  z
    .object({ ...base, kind: z.literal("probe"), routine: z.string().optional(), params: params.optional(), plan: planInputSchema.optional(), outputs: z.record(ident, z.string().min(1)).default({}) })
    .refine((o) => (o.routine === undefined) !== (o.plan === undefined), { message: "give exactly one of routine or plan" }),
  z.object({ ...base, kind: z.literal("manual"), checklist: z.array(z.string().min(1)).min(1) }),
  z.object({ ...base, kind: z.literal("measure"), features: z.array(featureSchema).min(1) }),
  z.object({ ...base, kind: z.literal("adjust"), changes: z.array(z.object({ target: z.string().min(1), expr: z.string().min(1), label: z.string().optional() })).min(1) }),
  z.object({
    ...base,
    kind: z.literal("align"),
    measure: z
      .object({ routine: z.string().optional(), params: params.optional(), plan: planInputSchema.optional() })
      .refine((m) => (m.routine === undefined) !== (m.plan === undefined), { message: "give exactly one of routine or plan" }),
    error: z.object({ magnitude: z.string().min(1), angleDeg: z.string().optional(), unit: z.enum(["mm", "deg"]).default("mm") }),
    instruction: z.string().min(1),
    present: z.string().optional(),
    maxRounds: z.number().int().min(1).max(50).default(5),
  }),
  z.object({ ...base, kind: z.literal("check"), question: z.string().min(1), method: z.enum(["camera", "human"]).default("human") }),
]);

export const processYamlSchema = z.object({
  id: ident.default("main"),
  name: z.string().min(1),
  setups: z.array(setupSchema).default([]),
  ops: z.array(opSchema).min(1),
});

type OpIn = z.output<typeof opSchema>;

// ---------------------------------------------------------------------------
// YAML -> Process
// ---------------------------------------------------------------------------

export function processId(partId: string | undefined, yamlId: string): string {
  return partId ? `${partId}:${yamlId}` : yamlId;
}

function yamlIdOf(p: Process): string {
  return p.partId && p.id.startsWith(`${p.partId}:`) ? p.id.slice(p.partId.length + 1) : p.id;
}

/** The label older versions gave a step without one of its own ("op10" → "Op 10"). */
function labelFor(id: string): string {
  const m = /^op_?(\d+)$/i.exec(id);
  return m ? `Op ${m[1]}` : id;
}

function toRequirement(r: z.output<typeof requirementSchema>): Requirement {
  if (typeof r === "string") return { kind: r };
  if ("kind" in r) return r;
  if ("tool" in r) return { kind: "tool", tool: r.tool };
  if ("probe_registered" in r) return { kind: "probe_registered", probe: r.probe_registered };
  if ("wcs_active" in r) return { kind: "wcs_active", wcs: r.wcs_active };
  return { kind: "op_passed", op: r.op_passed };
}

function toGate(g: z.output<typeof gateSchema>): Gate {
  return typeof g === "string" ? { label: g, expr: g } : { label: g.label ?? g.expr, expr: g.expr };
}

function toFeature(f: z.output<typeof featureSchema>): ExpectedFeature {
  return { name: f.name, where: f.where ?? f.name, nominal: f.nominal, tolMinus: f.tolMinus ?? f.tol ?? 0, tolPlus: f.tolPlus ?? f.tol ?? 0, unit: f.unit };
}

function toOp(o: OpIn): Op {
  const common = {
    id: o.id,
    label: "",
    savedLabel: o.label !== undefined && o.label !== labelFor(o.id) ? o.label : undefined,
    title: o.title,
    setupId: o.setup,
    requires: o.requires.map(toRequirement),
    passIf: o.passIf.map(toGate),
    notes: o.notes,
    labels: o.labels,
    setsOrigin: o.setsOrigin?.length ? [...new Set(o.setsOrigin)] : undefined,
  };
  switch (o.kind) {
    case "cut":
      return {
        ...common,
        kind: "cut",
        file: o.file,
        segment: o.segment,
        expect: o.expect.map(toFeature),
        stores: o.stores ? Object.fromEntries(Object.entries(o.stores).map(([k, v]) => [k, { label: v.label, from: v.from.toUpperCase() }])) : undefined,
      };
    case "probe":
      return { ...common, kind: "probe", routine: o.routine, params: o.params, plan: o.plan ? toPlanInput(o.plan) : undefined, outputs: o.outputs };
    case "manual":
      return { ...common, kind: "manual", checklist: o.checklist };
    case "measure":
      return { ...common, kind: "measure", features: o.features.map(toFeature) };
    case "adjust":
      return { ...common, kind: "adjust", changes: o.changes.map((c) => ({ target: c.target, expr: c.expr, label: c.label ?? c.target })) };
    case "align":
      return {
        ...common,
        kind: "align",
        measure: { routine: o.measure.routine, params: o.measure.params, plan: o.measure.plan ? toPlanInput(o.measure.plan) : undefined },
        error: { magnitude: o.error.magnitude, angleDeg: o.error.angleDeg, unit: o.error.unit },
        instruction: o.instruction,
        present: o.present,
        maxRounds: o.maxRounds,
      };
    case "check":
      return { ...common, kind: "check", question: o.question, method: o.method };
  }
}

/** Parse and validate process.yaml text. Version is 0 until registered with ProcessVersions. */
export function parseProcessYaml(text: string, partId: string | undefined): Process {
  let raw: unknown;
  try {
    raw = YAML.parse(text);
  } catch (e) {
    throw new ProcessError(`process.yaml is not valid YAML: ${(e as Error).message}`, [(e as Error).message]);
  }
  return processFromObject(raw, partId);
}

export function processFromObject(raw: unknown, partId: string | undefined): Process {
  const parsed = processYamlSchema.safeParse(raw);
  if (!parsed.success) throw ProcessError.of(parsed.error.issues.map((i) => schemaIssue(raw, i)), "process.yaml");
  const d = parsed.data;
  const setups: Setup[] = d.setups.map((s) => ({ id: s.id, name: s.name ?? s.id, fixtureId: s.fixture, wcs: s.wcs, stock: s.stock, clearanceZ: s.clearanceZ, model: toModelPlacement(s.model) }));
  const process: Process = withStepLabels({ id: processId(partId, d.id), partId, name: d.name, version: 0, setups, ops: d.ops.map(toOp) });
  validateProcess(process);
  return process;
}

// ---------------------------------------------------------------------------
// Plain-words problems (schema issues and cross-field checks)
// ---------------------------------------------------------------------------

const KINDS = ["cut", "probe", "manual", "measure", "adjust", "align", "check"];

/** Plain names for the fields people (and the editor) see. */
const FIELD_LABEL: Record<string, string> = {
  id: "the id",
  name: "the name",
  title: "the title",
  kind: "the kind of step",
  setup: "the setup",
  file: "the G-code file",
  segment: "the line range",
  expect: "the expected features",
  requires: "the requirements",
  passIf: "the pass-if checks",
  notes: "the notes",
  labels: "the value names",
  stores: "the stored values",
  routine: "the probe routine",
  params: "the routine settings",
  plan: "the probe moves",
  outputs: "the outputs",
  checklist: "the checklist",
  features: "the measurements",
  changes: "the offset changes",
  measure: "the measuring moves",
  error: "the error",
  magnitude: "the error size",
  angleDeg: "the error angle",
  instruction: "the instruction",
  present: "the move that presents the high side",
  maxRounds: "the most rounds",
  question: "the question",
  method: "who answers",
  wcs: "the WCS slot",
  fixture: "the fixture",
  stock: "the stock",
  clearanceZ: "Clearance Z",
  model: "the model",
  nominal: "the nominal value",
  tol: "the tolerance",
  tolMinus: "the minus tolerance",
  tolPlus: "the plus tolerance",
  unit: "the unit",
  where: "where to measure",
  target: "the offset to change",
  expr: "the expression",
  label: "the label",
  tool: "the tool number",
  probe_registered: "the probe",
  wcs_active: "the WCS",
  op_passed: "the step that must pass first",
};

const ITEM_LABEL: Record<string, string> = {
  checklist: "checklist item",
  features: "measurement",
  expect: "expected feature",
  changes: "offset change",
  requires: "requirement",
  passIf: "pass-if check",
  steps: "probe move",
  ops: "step",
  setups: "setup",
};

/** "measurement 2: the nominal value", "checklist item 3", "the title". */
function fieldLabel(path: readonly PropertyKey[]): string {
  const parts: string[] = [];
  for (let i = 0; i < path.length; i++) {
    const k = path[i];
    const next = path[i + 1];
    if (typeof k === "number") continue;
    const key = String(k);
    if (typeof next === "number") {
      parts.push(`${ITEM_LABEL[key] ?? key} ${next + 1}`);
      continue;
    }
    if (parts.length > 0 && key === "outputs") continue;
    const prev = path[i - 1];
    if (prev === "outputs" || prev === "params") {
      parts.push(`"${key}"`);
      continue;
    }
    parts.push(FIELD_LABEL[key] ?? key);
  }
  return parts.join(": ") || "this";
}

function cap(s: string): string {
  return s.length > 0 ? s[0]!.toUpperCase() + s.slice(1) : s;
}

function at(raw: unknown, path: readonly PropertyKey[]): unknown {
  let cur: unknown = raw;
  for (const k of path) cur = cur && typeof cur === "object" ? (cur as Record<string, unknown>)[String(k)] : undefined;
  return cur;
}

function fieldPath(path: readonly PropertyKey[]): string | undefined {
  if (path.length === 0) return undefined;
  let out = "";
  for (const k of path) out += typeof k === "number" ? `[${k}]` : out ? `.${String(k)}` : String(k);
  return out;
}

type ZIssue = z.core.$ZodIssue;

/** One schema (zod) issue as a plain-words ProcessIssue: which step or setup, what's wrong, how to fix. */
function schemaIssue(raw: unknown, i: ZIssue): ProcessIssue {
  const path = i.path;
  let where = "Process";
  let opId: string | undefined;
  let setupId: string | undefined;
  let inner: readonly PropertyKey[] = path;
  let isOp = false;
  if ((path[0] === "ops" || path[0] === "setups") && typeof path[1] === "number") {
    const item = at(raw, path.slice(0, 2)) as Record<string, unknown> | undefined;
    const id = typeof item?.["id"] === "string" ? (item["id"] as string) : undefined;
    if (path[0] === "ops") {
      where = stepWhere(path[1], id, item?.["title"]);
      opId = id;
      isOp = true;
    } else {
      where = setupWhere(path[1], id, item?.["name"]);
      setupId = id;
    }
    inner = path.slice(2);
  }
  const value = at(raw, path);
  const label = fieldLabel(inner);
  const last = inner[inner.length - 1];
  let text: string;
  switch (i.code) {
    case "custom": {
      if (i.message === "give exactly one of routine or plan") {
        const spec = at(raw, path) as Record<string, unknown> | undefined;
        const both = spec?.["routine"] !== undefined && spec?.["plan"] !== undefined;
        text = both ? "Use a built-in probe routine or your own probe moves, not both." : "Pick a built-in probe routine, or add your own probe moves.";
      } else if (i.message === "give tol, or both tolMinus and tolPlus") {
        const f = value as Record<string, unknown> | undefined;
        const name = typeof f?.["name"] === "string" ? ` "${f["name"]}"` : "";
        text = `${cap(label)}${name} needs a tolerance: give ± (tol), or both the minus and plus tolerances.`;
      } else {
        text = inner.length ? `${cap(label)}: ${i.message}` : i.message;
      }
      break;
    }
    case "invalid_union":
      if (last === "kind" || ("discriminator" in i && i.discriminator === "kind")) text = `"${String(value)}" isn't a kind of step. Use one of: ${KINDS.join(", ")}.`;
      else if (inner.includes("requires"))
        text = `${cap(label)} isn't one I know. Use idle, homed, preflight_passed, { tool: 1 }, { probe_registered: 3d }, { wcs_active: G54 } or { op_passed: op10 }.`;
      else text = `${cap(label)} isn't in a form I know.`;
      break;
    case "invalid_format":
      if (last === "from" && inner.includes("stores")) text = `${cap(label)} "${String(value)}" isn't a work origin and axis. Write it like "G59.Z" (G54 to G59.3, then X, Y, Z, A or B).`;
      else text = `${cap(label)} "${String(value)}" can't be used in expressions. Use letters, digits and _, starting with a letter (like stem_d).`;
      break;
    case "too_small":
      if (i.origin === "string") text = `${cap(label)} is empty.${emptyHint(last, isOp)}`;
      else if (i.origin === "array") text = emptyList(last);
      else text = `${cap(label)} must be ${String(i.minimum)} or more.`;
      break;
    case "too_big":
      text = last === "clearanceZ" ? "Clearance Z must be 0 or below (machine Z is negative under the top of travel)." : `${cap(label)} must be ${String(i.maximum)} or less.`;
      break;
    case "invalid_type":
      // the canonical YAML drops empty lists, so a missing list reads as an empty one
      if (value === undefined && i.expected === "array") text = emptyList(last);
      else if (value === undefined) text = `${cap(label)} is missing.${emptyHint(last, isOp)}`;
      else text = `${cap(label)} should be ${i.expected === "number" ? "a number" : i.expected === "string" ? "text" : `a ${i.expected}`}.`;
      break;
    case "invalid_value":
      text = `${cap(label)} must be one of: ${i.values.map(String).join(", ")}.`;
      break;
    default:
      text = `${cap(label)}: ${i.message}`;
  }
  return { where, opId, setupId, field: fieldPath(inner), text };
}

function emptyHint(field: PropertyKey | undefined, isOp: boolean): string {
  switch (field) {
    case "title":
      return " Give the step a short name.";
    case "name":
      return isOp ? "" : " Give it a name.";
    case "file":
      return " Pick a G-code file from the Part.";
    case "question":
      return " Write the yes/no question.";
    case "instruction":
      return " Write what to tell the person each round.";
    case "expr":
    case "magnitude":
      return " Write an expression, like op40.top_z - 16.265.";
    case "target":
      return " Name the offset, like G54.Z.";
    default:
      return "";
  }
}

function emptyList(field: PropertyKey | undefined): string {
  switch (field) {
    case "checklist":
      return "The checklist is empty. Add at least one item.";
    case "features":
      return "There's nothing to measure. Add at least one measurement.";
    case "changes":
      return "There are no offset changes. Add at least one.";
    case "ops":
      return "The process has no steps. Add at least one step.";
    case "steps":
      return "The probe moves are empty. Add at least one move.";
    default:
      return `${cap(FIELD_LABEL[String(field)] ?? String(field))} is empty.`;
  }
}

/** Plain name of an expression field inside an op. */
function exprField(field: string): string {
  if (field === "passIf") return "the pass-if check";
  if (field.startsWith("outputs.")) return `the output "${field.slice(8)}"`;
  if (field.startsWith("changes.")) return `the change to ${field.slice(8)}`;
  if (field === "error.magnitude") return "the error size";
  if (field === "error.angleDeg") return "the error angle";
  if (field === "instruction") return "a {…} in the instruction";
  if (field === "present") return "a {…} in the present move";
  if (field.startsWith("params.") || field.startsWith("measure.params.")) return `the setting "${field.split(".").pop() ?? field}"`;
  return field;
}

const WCS_ORDER: WcsSlot[] = ["G54", "G55", "G56", "G57", "G58", "G59"];

/** An inline plan stores into `slot` (G10 L20 P0 while it is active, or G10 L20 Pn naming it). */
function planWritesWcs(plan: PlanInput, slot: WcsSlot, setupSlot: WcsSlot): boolean {
  let active: string = setupSlot;
  for (const step of plan.steps)
    for (const line of step.gcode) {
      const code = line.replace(/\([^)]*\)/g, " ").replace(/;.*$/, "").toUpperCase();
      const sel = /\bG\s*0*(5[4-9])(?![.\d])/.exec(code);
      if (/\bG\s*0*10(?![.\d])/.test(code) && /\bL\s*20(?![.\d])/.test(code)) {
        const n = Number(/\bP\s*(\d+)/.exec(code)?.[1] ?? 0);
        if ((n === 0 ? active : WCS_ORDER[n - 1]) === slot) return true;
      } else if (sel) active = `G${sel[1]}`;
    }
  return false;
}

/** A probe or adjust op writes `slot` (its setup uses `setupSlot`, which "wcs" refers to), or Will sets it in the step (setsOrigin). */
export function opWritesWcs(op: Op, slot: WcsSlot, setupSlot: WcsSlot): boolean {
  if (op.setsOrigin?.length && setupSlot === slot) return true;
  if (op.kind === "probe") {
    const z = op.params?.["zeroWcs"];
    if (typeof z === "string" && (z.toUpperCase() === slot || (z.toLowerCase() === "wcs" && setupSlot === slot))) return true;
    return op.plan !== undefined && planWritesWcs(op.plan, slot, setupSlot);
  }
  if (op.kind === "adjust")
    return op.changes.some((c) => {
      const m = /^(?:set:)?(G5[4-9]|wcs)\.[XYZ]$/i.exec(c.target.trim());
      return m !== null && (m[1]!.toLowerCase() === "wcs" ? setupSlot === slot : m[1]!.toUpperCase() === slot);
    });
  return false;
}

/**
 * Setups may share a WCS slot only if every later setup on that slot zeroes it itself (a probe or
 * adjust op of that setup writes the slot) before its first cut op; otherwise it would cut on the
 * earlier setup's zero.
 */
export function sharedWcsIssues(p: Process): string[] {
  return sharedWcsProblems(p).map(issueLine);
}

/**
 * The same, structured: the setup each problem is in (for the editor). The line reads on its own
 * ("setups: Setup 2 shares G54 with Setup 1 but never zeroes it before 'Face'. …").
 */
export function sharedWcsProblems(p: Process): ProcessIssue[] {
  const issues: ProcessIssue[] = [];
  const first = new Map<WcsSlot, Setup>();
  for (const s of p.setups) {
    const owner = first.get(s.wcs);
    if (!owner) {
      first.set(s.wcs, s);
      continue;
    }
    let zeroed = false;
    let cut: Op | undefined;
    for (const op of p.ops) {
      if (op.setupId !== s.id) continue;
      if (op.kind === "cut") {
        cut = op;
        break;
      }
      if (opWritesWcs(op, s.wcs, s.wcs)) {
        zeroed = true;
        break;
      }
    }
    if (!zeroed)
      issues.push({
        where: "setups",
        opId: undefined,
        setupId: s.id,
        field: "wcs",
        text: `${s.name} shares ${s.wcs} with ${owner.name} but never zeroes it${cut ? ` before '${cut.title}'` : ""}. Add a probe step, or give ${s.name} its own WCS.`,
      });
  }
  return issues;
}

/**
 * Built-in routines must exist and get only their own settings. Checked when a process is saved
 * (Steps editor, copilot, Save Part), not when one loads, so a process saved before this check
 * still opens and its step fails when it runs, as before.
 */
export function routineIssues(p: Process): ProcessIssue[] {
  const out: ProcessIssue[] = [];
  for (const [i, op] of p.ops.entries()) {
    const spec = op.kind === "probe" ? op : op.kind === "align" ? op.measure : undefined;
    if (!spec?.routine) continue;
    const text = routineProblem(spec.routine, spec.params);
    if (text) out.push({ where: stepWhere(i, op.id, op.title), opId: op.id, setupId: op.setupId, field: "routine", text });
  }
  return out;
}

/** Cross-field checks: unique ids, setup refs, shared WCS slots, expressions that parse and refer to earlier ops. */
export function validateProcess(p: Process): void {
  const issues: ProcessIssue[] = [];
  const setupIds = new Set<string>();
  for (const [i, s] of p.setups.entries()) {
    if (setupIds.has(s.id)) issues.push({ where: setupWhere(i, s.id, s.name), opId: undefined, setupId: s.id, field: "id", text: `Another setup already has the id "${s.id}". Give each setup its own id.` });
    setupIds.add(s.id);
  }
  issues.push(...sharedWcsProblems(p));
  const allOps = new Map(p.ops.map((o, i) => [o.id, i] as const));
  const labels = withStepLabels(p).ops;
  const seen = new Set<string>();
  for (const [i, op] of p.ops.entries()) {
    const where = stepWhere(i, op.id, op.title);
    const add = (field: string | undefined, text: string) => issues.push({ where, opId: op.id, setupId: op.setupId, field, text });
    if (op.setsOrigin?.length && !op.setupId) add("setsOrigin", "It sets a work origin, but it has no setup, so there's no origin to set. Give it a setup.");
    const laterOrMissing = (ref: string): string => {
      const j = allOps.get(ref);
      return j === undefined ? `there's no step ${ref}` : j === i ? `${ref} is this step` : `${ref} is ${stepInText(labels[j]?.label ?? `Step ${j + 1}`)}, which comes later`;
    };
    const checkExpr = (field: string, src: string) => {
      const what = exprField(field);
      try {
        parseExpr(src);
        for (const r of refsOf(src)) {
          if (r.op !== undefined && !seen.has(r.op))
            add(field, `${cap(what)} uses ${r.op}.${r.name}, but ${laterOrMissing(r.op)}. A step can only use values from steps before it.`);
        }
      } catch (e) {
        add(field, `${cap(what)} "${short(src)}" isn't a valid expression (${(e as Error).message}). Write it like op40.top_z - 16.265 or runout <= 0.05.`);
      }
    };
    if (seen.has(op.id)) add("id", `Another step already has the id "${op.id}". Give each step its own id.`);
    if (op.setupId !== undefined && !setupIds.has(op.setupId)) add("setup", `It's in setup "${op.setupId}", which doesn't exist. Pick one of the setups, or add that setup.`);
    for (const r of op.requires)
      if (r.kind === "op_passed" && !seen.has(r.op)) add("requires", `It needs ${r.op} to pass first, but ${laterOrMissing(r.op)}. Move this step after it, or drop the requirement.`);
    for (const g of op.passIf) checkExpr("passIf", g.expr);
    const paramExprs = (ps: Record<string, number | string> | undefined, field: string) => {
      // String params are expressions (e.g. "op40.topZ + 2") or plain words (e.g. "G55"); only check op refs.
      for (const [k, v] of Object.entries(ps ?? {})) {
        if (typeof v !== "string") continue;
        let refs: { op: string | undefined; name: string }[];
        try {
          refs = refsOf(v);
        } catch {
          continue;
        }
        for (const r of refs)
          if (r.op !== undefined && !seen.has(r.op))
            add(`${field}.${k}`, `${cap(exprField(`${field}.${k}`))} uses ${r.op}.${r.name}, but ${laterOrMissing(r.op)}. A step can only use values from steps before it.`);
      }
    };
    switch (op.kind) {
      case "cut":
        if (op.segment && op.segment.to < op.segment.from) add("segment", `The line range ends (${op.segment.to}) before it starts (${op.segment.from}). Swap the two numbers.`);
        if (/(^|\/)\.\.(\/|$)/.test(op.file) || op.file.startsWith("/")) add("file", `The file "${short(op.file)}" is outside the Part's folder. Pick a G-code file from the Part.`);
        break;
      case "probe":
        for (const [k, v] of Object.entries(op.outputs)) checkExpr(`outputs.${k}`, v);
        paramExprs(op.params, "params");
        break;
      case "adjust":
        for (const c of op.changes) checkExpr(`changes.${c.target}`, c.expr);
        break;
      case "align":
        checkExpr("error.magnitude", op.error.magnitude);
        if (op.error.angleDeg) checkExpr("error.angleDeg", op.error.angleDeg);
        for (const e of templateExprs(op.instruction)) checkExpr("instruction", e);
        if (op.present) for (const e of templateExprs(op.present)) checkExpr("present", e);
        paramExprs(op.measure.params, "measure.params");
        break;
      default:
        break;
    }
    seen.add(op.id);
  }
  if (issues.length) throw ProcessError.of(issues);
}

// ---------------------------------------------------------------------------
// Process -> YAML (canonical)
// ---------------------------------------------------------------------------

function clean<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && !(Array.isArray(v) && v.length === 0))) as Partial<T>;
}

function reqOut(r: Requirement): unknown {
  switch (r.kind) {
    case "idle":
    case "homed":
    case "preflight_passed":
      return r.kind;
    case "tool":
      return { tool: r.tool };
    case "probe_registered":
      return { probe_registered: r.probe };
    case "wcs_active":
      return { wcs_active: r.wcs };
    case "op_passed":
      return { op_passed: r.op };
  }
}

function featureOut(f: ExpectedFeature): unknown {
  const sym = f.tolMinus === f.tolPlus;
  return clean({ name: f.name, where: f.where === f.name ? undefined : f.where, nominal: f.nominal, tol: sym ? f.tolMinus : undefined, tolMinus: sym ? undefined : f.tolMinus, tolPlus: sym ? undefined : f.tolPlus, unit: f.unit === "mm" ? undefined : f.unit });
}

function opOut(op: Op): unknown {
  const common = {
    id: op.id,
    label: op.savedLabel,
    title: op.title,
    kind: op.kind,
    setup: op.setupId,
    requires: op.requires.map(reqOut),
    passIf: op.passIf.map((g) => (g.label === g.expr ? g.expr : { label: g.label, expr: g.expr })),
    notes: op.notes,
    labels: op.labels && Object.keys(op.labels).length ? op.labels : undefined,
    setsOrigin: op.setsOrigin?.length ? op.setsOrigin : undefined,
  };
  switch (op.kind) {
    case "cut":
      return clean({ ...common, file: op.file, segment: op.segment, expect: op.expect.map(featureOut), stores: op.stores && Object.keys(op.stores).length ? op.stores : undefined });
    case "probe":
      return clean({ ...common, routine: op.routine, params: op.params, plan: op.plan, outputs: Object.keys(op.outputs).length ? op.outputs : undefined });
    case "manual":
      return clean({ ...common, checklist: op.checklist });
    case "measure":
      return clean({ ...common, features: op.features.map(featureOut) });
    case "adjust":
      return clean({ ...common, changes: op.changes.map((c) => clean({ target: c.target, expr: c.expr, label: c.label === c.target ? undefined : c.label })) });
    case "align":
      return clean({
        ...common,
        measure: clean({ routine: op.measure.routine, params: op.measure.params, plan: op.measure.plan }),
        error: clean({ magnitude: op.error.magnitude, angleDeg: op.error.angleDeg, unit: op.error.unit }),
        instruction: op.instruction,
        present: op.present,
        maxRounds: op.maxRounds,
      });
    case "check":
      return clean({ ...common, question: op.question, method: op.method });
  }
}

export function processToYaml(p: Process): string {
  const doc = {
    id: yamlIdOf(p),
    name: p.name,
    setups: p.setups.map((s) => clean({ id: s.id, name: s.name === s.id ? undefined : s.name, wcs: s.wcs, fixture: s.fixtureId, stock: s.stock, clearanceZ: s.clearanceZ, model: fromModelPlacement(s.model) })),
    ops: p.ops.map(opOut),
  };
  return `# Process for this part. Edited by hand, by the design agent, or by the controller (committed on the controller branch).\n${YAML.stringify(clean(doc), { lineWidth: 120 })}`;
}

/** Files (repo paths) the ops read, in op order. */
export function processFiles(p: Process): { opId: string; path: string }[] {
  return p.ops.flatMap((o) => (o.kind === "cut" ? [{ opId: o.id, path: o.file }] : []));
}

export function summaryOfProcess(p: Process): ProcessSummary {
  return { id: p.id, name: p.name, version: p.version, ops: p.ops.length };
}

// ---------------------------------------------------------------------------
// Versions
// ---------------------------------------------------------------------------

export interface VersionMeta {
  /** Part commit the version was taken at (files are read at this commit). */
  commit: string | undefined;
  /** MD5 per file path the ops use. */
  files: Record<string, string>;
}

function stable(v: unknown): string {
  return JSON.stringify(v, (_k, val: unknown) =>
    val && typeof val === "object" && !Array.isArray(val) ? Object.fromEntries(Object.entries(val as Record<string, unknown>).filter(([, x]) => x !== undefined).sort(([a], [b]) => (a < b ? -1 : 1))) : val,
  );
}

/**
 * How a version is stored: with the step's own label (or the old "Op 10" default), as before steps
 * were numbered by position. So a version saved earlier keeps its hash, and moving to a newer or
 * older controller doesn't make every Part look changed.
 */
function toStored(p: Process): Process {
  return { ...p, ops: p.ops.map(({ savedLabel, ...op }) => ({ ...op, label: savedLabel ?? labelFor(op.id) }) as Op) };
}

function fromStored(json: string): Process {
  const p = JSON.parse(json) as Process;
  return withStepLabels({ ...p, ops: p.ops.map((op) => (op.label === labelFor(op.id) ? op : { ...op, savedLabel: op.label })) });
}

export function contentHash(p: Process, files: Record<string, string>): string {
  const { version: _v, ...rest } = toStored(p);
  return createHash("sha256").update(stable({ process: rest, files })).digest("hex");
}

interface VersionRow {
  id: string;
  version: number;
  part: string | null;
  commit_sha: string | null;
  hash: string;
  files: string;
  json: string;
}

/** Process versions in SQLite. A new version is created only when the content or file MD5s change. */
export class ProcessVersions {
  constructor(private db: Database.Database) {
    db.exec(`CREATE TABLE IF NOT EXISTS process_versions (
      id TEXT NOT NULL, version INTEGER NOT NULL, part TEXT, commit_sha TEXT, hash TEXT NOT NULL,
      files TEXT NOT NULL, created INTEGER NOT NULL, json TEXT NOT NULL, PRIMARY KEY (id, version)
    )`);
  }

  /** Register a parsed process. Returns the (possibly new) version and whether it was created. */
  record(p: Process, meta: VersionMeta): { process: Process; created: boolean } {
    const hash = contentHash(p, meta.files);
    const latest = this.latestRow(p.id);
    if (latest && latest.hash === hash) {
      // Same content; keep the version but remember the newest commit it is valid at.
      if (meta.commit && latest.commit_sha !== meta.commit) this.db.prepare("UPDATE process_versions SET commit_sha = ? WHERE id = ? AND version = ?").run(meta.commit, p.id, latest.version);
      return { process: fromStored(latest.json), created: false };
    }
    const version = (latest?.version ?? 0) + 1;
    const process: Process = withStepLabels({ ...p, version });
    this.db
      .prepare("INSERT INTO process_versions (id, version, part, commit_sha, hash, files, created, json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(p.id, version, p.partId ?? null, meta.commit ?? null, hash, JSON.stringify(meta.files), Date.now(), JSON.stringify(toStored(process)));
    return { process, created: true };
  }

  get(id: string, version: number): Process | undefined {
    const r = this.db.prepare("SELECT * FROM process_versions WHERE id = ? AND version = ?").get(id, version) as VersionRow | undefined;
    return r ? fromStored(r.json) : undefined;
  }

  meta(id: string, version: number): VersionMeta | undefined {
    const r = this.db.prepare("SELECT * FROM process_versions WHERE id = ? AND version = ?").get(id, version) as VersionRow | undefined;
    return r ? { commit: r.commit_sha ?? undefined, files: JSON.parse(r.files) as Record<string, string> } : undefined;
  }

  latest(id: string): Process | undefined {
    const r = this.latestRow(id);
    return r ? fromStored(r.json) : undefined;
  }

  /** Latest version of each process belonging to a part. */
  forPart(partId: string): Process[] {
    const rows = this.db
      .prepare("SELECT p.* FROM process_versions p JOIN (SELECT id, MAX(version) v FROM process_versions WHERE part = ? GROUP BY id) m ON p.id = m.id AND p.version = m.v ORDER BY p.id")
      .all(partId) as VersionRow[];
    return rows.map((r) => fromStored(r.json));
  }

  private latestRow(id: string): VersionRow | undefined {
    return this.db.prepare("SELECT * FROM process_versions WHERE id = ? ORDER BY version DESC LIMIT 1").get(id) as VersionRow | undefined;
  }
}
