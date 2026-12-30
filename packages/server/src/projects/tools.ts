/**
 * Part / run / traveler views and the tools built on them: copilot tools (get_part_context,
 * get_run_status, get_traveler, record_fact, propose_adjustment, run_next_op), MCP tools
 * (part_list, part_get_context, part_sync, part_note, run_status, traveler_get, measure_record),
 * and the copilot agent hooks (part brief in the system prompt, run context per turn, AI lock).
 */
import { ROUTINE_IDS } from "./routineParams.js";
import { createHash } from "node:crypto";
import { patchProcess, saveProcessChecked, type ProcessEditor, type ProcessPatch } from "./processSave.js";
import { ProcessError } from "./process.js";
import { z } from "zod";
import { unlabelledValues, type Op, type OpRecord, type Run, type Traveler, type WcsSlot } from "@spindlemate/protocol";
import type { CopilotAgentHooks, CopilotTool } from "../copilot/copilot.js";
import type { ToolOutcome } from "../copilot/tools.js";
import type { McpTool } from "../mcp/server.js";
import type { McpTokenRecord } from "../mcp/tokens.js";
import type { AiHolder } from "./aiLock.js";
import { fmtNum } from "./expr.js";
import type { Projects } from "./index.js";
import { runTopic, type Actor } from "./runs.js";

const BRIEF_MAX = 6000;
const DECISIONS_MAX = 3000;

function truncate(s: string | undefined, n: number): string | undefined {
  if (s === undefined) return undefined;
  return s.length > n ? `${s.slice(0, n)}\n… [truncated ${s.length - n} chars; read the full file with get_part_context]` : s;
}

const r4 = (n: number | undefined) => (n === undefined ? undefined : Math.round(n * 10000) / 10000);
const roundValues = (v: Record<string, number>) => Object.fromEntries(Object.entries(v).map(([k, x]) => [k, r4(x)]));

async function run<T>(fn: () => Promise<T> | T): Promise<ToolOutcome> {
  try {
    return { ok: true, result: await fn() };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

function parse<S extends z.ZodType>(schema: S, input: unknown): z.output<S> {
  const p = schema.safeParse(input ?? {});
  if (!p.success) throw new Error(`Invalid input: ${z.prettifyError(p.error)}`);
  return p.data;
}

// ---------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------

export class ProjectViews {
  constructor(
    private p: Projects,
    /** Read a WCS offset for the setup line of the turn context (optional; machine read). */
    private readWcs: (wcs: WcsSlot) => Promise<{ x: number; y: number; z: number } | undefined> = async () => undefined,
  ) {}

  /** The run a tool means: the given id, else the open part's open run, else any open run, else the latest. */
  resolveRun(runId: string | undefined, partId: string | undefined): Run {
    if (runId) {
      const r = this.p.runs.get(runId);
      if (!r) throw new Error(`No run ${runId}`);
      return r;
    }
    const open = this.p.runs.open();
    const scoped = partId ? open.filter((r) => r.partId === partId) : open;
    const pick = scoped.find((r) => r.status === "active") ?? scoped[0] ?? open.find((r) => r.status === "active") ?? open[0] ?? this.p.runs.list(1)[0];
    if (!pick) throw new Error("There are no runs yet");
    return pick;
  }

  private opOf(run: Run, opId: string): Op | undefined {
    return this.p.processes.get(run.processId, run.processVersion)?.ops.find((o) => o.id === opId);
  }

  runView(run: Run) {
    const proc = this.p.processes.get(run.processId, run.processVersion);
    const latest = this.p.processes.latest(run.processId);
    const cur = run.cursor ? { op: this.opOf(run, run.cursor.opId), rec: run.pieces.find((t) => t.pieceNo === run.cursor!.piece)?.ops.find((r) => r.opId === run.cursor!.opId) } : undefined;
    const eta = this.p.runs.eta(run);
    return {
      id: run.id,
      name: run.name,
      partId: run.partId,
      process: { id: run.processId, version: run.processVersion, latestVersion: latest?.version, newerVersionAvailable: latest !== undefined && latest.version > run.processVersion },
      status: run.status,
      order: run.order,
      quantity: run.quantity,
      cursor: run.cursor && cur?.op ? { piece: run.cursor.piece, opId: cur.op.id, label: cur.op.label, title: cur.op.title, kind: cur.op.kind, status: cur.rec?.status } : undefined,
      requests: this.p.runs.requests().filter((r) => r.runId === run.id),
      pieces: run.pieces.map((t) => ({ piece: t.pieceNo, status: t.status, opsDone: t.ops.filter((r) => ["passed", "overridden", "skipped"].includes(r.status)).length, ops: t.ops.length })),
      ops: proc?.ops.map((o) => ({ id: o.id, label: o.label, kind: o.kind, title: o.title, setup: o.setupId })),
      etaMinutes: eta === undefined ? undefined : Math.round(eta / 6000) / 10,
      opMedianMinutes: Object.fromEntries(Object.entries(run.opDurations).map(([k, v]) => [k, Math.round(v / 6000) / 10])),
    };
  }

  recordView(run: Run, r: OpRecord) {
    const op = this.opOf(run, r.opId);
    return {
      opId: r.opId,
      label: op?.label,
      title: op?.title,
      kind: op?.kind,
      status: r.status,
      values: roundValues(r.values),
      measurements: r.measurements.length ? r.measurements : undefined,
      rounds: r.rounds.length ? r.rounds.map((x) => ({ magnitude: r4(x.magnitude), angleDeg: r4(x.angleDeg), instruction: x.instruction })) : undefined,
      gates: r.gateResults.length ? r.gateResults : undefined,
      ran: r.ran,
      offsetChanges: r.offsetChanges.length ? r.offsetChanges : undefined,
      plans: r.planIds.length ? r.planIds : undefined,
      note: r.note,
      minutes: r.startedAt !== undefined && r.finishedAt !== undefined ? Math.round((r.finishedAt - r.startedAt) / 6000) / 10 : undefined,
    };
  }

  travelerView(run: Run, piece: number | undefined) {
    const n = piece ?? run.cursor?.piece ?? run.pieces.find((t) => t.status === "in_progress")?.pieceNo ?? 1;
    const t: Traveler | undefined = run.pieces.find((x) => x.pieceNo === n);
    if (!t) throw new Error(`Run ${run.name} has no piece ${n}`);
    return { runId: run.id, run: run.name, piece: t.pieceNo, status: t.status, notes: t.notes, ops: t.ops.map((r) => this.recordView(run, r)) };
  }

  /** The same op on earlier pieces (drift and bias across the batch). */
  sameOpEarlier(run: Run, opId: string, beforePiece: number) {
    return run.pieces
      .filter((t) => t.pieceNo < beforePiece)
      .map((t) => {
        const r = t.ops.find((x) => x.opId === opId);
        return r && r.status !== "pending" ? { piece: t.pieceNo, status: r.status, values: roundValues(r.values), measurements: r.measurements.length ? r.measurements.map((m) => ({ f: m.feature, v: m.value, ok: m.ok })) : undefined, rounds: r.rounds.length ? r.rounds.map((x) => r4(x.magnitude)) : undefined } : undefined;
      })
      .filter((x) => x !== undefined);
  }

  async partContext(partId: string) {
    const p = this.p.parts;
    const d = await p.detail(partId);
    const process = this.p.processes.forPart(partId)[0];
    const runs = this.p.runs.open().filter((r) => r.partId === partId);
    return {
      part: { id: d.id, name: d.name, origin: d.origin, head: d.head, behind: d.behind, ahead: d.ahead, material: d.manifest.material },
      brief: truncate(d.briefMarkdown, 20_000),
      decisions: truncate(d.decisionsMarkdown, 10_000),
      facts: d.facts.slice(-40).map((f) => ({ text: f.text, tags: f.tags, source: f.source, ts: f.ts ? new Date(f.ts).toISOString() : undefined })),
      files: d.files.filter((f) => f.kind !== "other").map((f) => ({ path: f.path, kind: f.kind, size: f.size, md5: f.md5 })),
      process: process ? { id: process.id, name: process.name, version: process.version, setups: process.setups, ops: process.ops } : undefined,
      processError: p.processError(partId),
      runs: runs.map((r) => this.runView(r)),
    };
  }

  /** Compact per-turn context for the copilot. */
  async turnContext(partId: string | undefined): Promise<string | undefined> {
    const lines: string[] = [];
    if (partId && this.p.parts.exists(partId)) {
      const s = await this.p.parts.summary(partId);
      const proc = this.p.processes.forPart(partId)[0];
      lines.push(`part: ${JSON.stringify({ id: s.id, name: s.name, head: s.head?.slice(0, 8), behind: s.behind, process: proc ? `${proc.name} v${proc.version} (${proc.ops.length} ops)` : undefined, processError: this.p.parts.processError(partId) })}`);
      const facts = this.p.parts.facts(partId).slice(-12);
      if (facts.length) {
        lines.push("facts:");
        for (const f of facts) lines.push(`- ${f.text}${f.tags.length ? ` [${f.tags.join(", ")}]` : ""}`);
      }
    }
    let run: Run | undefined;
    try {
      run = this.resolveRun(undefined, partId);
    } catch {
      run = undefined;
    }
    if (run && (run.status === "active" || run.status === "paused")) {
      const v = this.runView(run);
      lines.push(`run: ${JSON.stringify({ id: v.id, name: v.name, status: v.status, process: v.process, cursor: v.cursor, quantity: v.quantity, piecesDone: v.pieces.filter((p) => p.status === "done").length, etaMinutes: v.etaMinutes })}`);
      if (v.requests.length) lines.push(`waiting_for: ${JSON.stringify(v.requests)}`);
      if (run.cursor) {
        const t = this.travelerView(run, run.cursor.piece);
        lines.push(`traveler_piece_${t.piece}: ${JSON.stringify(t.ops.filter((o) => o.status !== "pending").map((o) => ({ op: o.opId, status: o.status, values: o.values, measurements: o.measurements, rounds: o.rounds?.map((r) => r.magnitude), note: o.note })))}`);
        const earlier = this.sameOpEarlier(run, run.cursor.opId, run.cursor.piece);
        if (earlier.length) lines.push(`same_op_earlier_pieces (${run.cursor.opId}): ${JSON.stringify(earlier)}`);
        const proc = this.p.processes.get(run.processId, run.processVersion);
        const op = proc?.ops.find((o) => o.id === run!.cursor!.opId);
        const setup = op?.setupId ? proc?.setups.find((s) => s.id === op.setupId) : undefined;
        if (setup) {
          const off = await withTimeout(this.readWcs(setup.wcs), 1500).catch(() => undefined);
          lines.push(`setup: ${JSON.stringify({ id: setup.id, name: setup.name, wcs: setup.wcs, offset: off ? { x: r4(off.x), y: r4(off.y), z: r4(off.z) } : "unavailable", stock: setup.stock })}`);
        }
      }
      if (run.status === "paused") lines.push("run_paused: Will paused or set aside this run; nothing in it waits on him until he resumes it. Don't push its steps.");
    } else if (partId) {
      // Say so plainly: an earlier turn may have talked about a run that has since ended.
      lines.push(`run: none open${run && run.partId === partId ? ` (the last one, "${run.name}", is ${run.status}, updated ${new Date(run.updatedAt).toTimeString().slice(0, 5)})` : ""}. run_* tools need an open run: Will starts one from Part → Runs, or at a step with ▶ Run → "Start a full run here".`);
    }
    if (!lines.length) return undefined;
    return `<part_context>\n${lines.join("\n")}\n</part_context>`;
  }

  /** Stable part text for the system prompt (brief + decisions), or undefined. */
  systemText(partId: string | undefined): string | undefined {
    if (!partId || !this.p.parts.exists(partId)) return undefined;
    const p = this.p.parts;
    const m = p.manifest(partId);
    let brief: string | undefined;
    let decisions: string | undefined;
    try {
      brief = p.readWorking(partId, m.brief ?? "PART.md").toString("utf8");
    } catch {
      brief = undefined;
    }
    try {
      decisions = p.readWorking(partId, m.decisions ?? "decisions.md").toString("utf8");
    } catch {
      decisions = undefined;
    }
    return [
      `# Open part: ${m.name} (${partId})`,
      "You are this part's agent. The brief and decisions below come from the part repo; the per-turn <part_context> block has the live run, traveler and facts.",
      brief ? `## Brief (PART.md)\n${truncate(brief, BRIEF_MAX)}` : "## Brief\n(no PART.md)",
      decisions ? `## Design decisions\n${truncate(decisions, DECISIONS_MAX)}` : "",
    ]
      .filter(Boolean)
      .join("\n\n");
  }
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("timeout")), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(t);
        reject(e instanceof Error ? e : new Error(String(e)));
      },
    );
  });
}

// ---------------------------------------------------------------------------
// Shared actions
// ---------------------------------------------------------------------------

const adjustmentSchema = z.object({
  runId: z.string().optional().describe("Run id; defaults to the open part's active run"),
  changes: z
    .array(
      z.object({
        target: z.string().describe('Offset as "G55.Z" (added to the offset), "set:G55.Z" (new absolute offset), "wcs.Z" (the current op setup\'s WCS), or a value name'),
        delta: z.number().describe("mm (or the value for set:/named targets)"),
        label: z.string().optional(),
      }),
    )
    .min(1)
    .max(6),
  reason: z.string().min(1).describe("Why: the measurement or trend that motivates it"),
});

async function proposeAdjustment(p: Projects, v: ProjectViews, input: z.output<typeof adjustmentSchema>, actor: Actor, holder: AiHolder | undefined, partId: string | undefined) {
  if (holder) {
    const refusal = p.lock.require(holder);
    if (refusal) throw new Error(refusal);
  }
  const run = v.resolveRun(input.runId, partId);
  const r = await p.runs.proposeAdjustment(run.id, input.changes.map((c) => ({ target: c.target, delta: c.delta, label: c.label })), input.reason, actor);
  return {
    runId: run.id,
    diff: r.diff,
    note: r.replaced ? "Replaced the adjust op's computed diff; Will approves it in the UI." : "Shown to Will as an adjustment to approve; nothing changes on the machine until Will approves it.",
  };
}

async function runNextOp(p: Projects, v: ProjectViews, runId: string | undefined, actor: Actor, holder: AiHolder | undefined, partId: string | undefined) {
  const run = v.resolveRun(runId, partId);
  if (run.status !== "active") return { runId: run.id, status: run.status, note: `The run is ${run.status}; Will starts or resumes it in the UI.` };
  if (!run.cursor) return { runId: run.id, note: "The run has no current op" };
  const req = p.runs.requests().find((r) => r.runId === run.id && r.kind !== "approve_adjust") ?? p.runs.requests().find((r) => r.runId === run.id);
  if (!req) return { runId: run.id, cursor: run.cursor, note: "The current op is already running." };
  if (req.kind !== "start_op") return { runId: run.id, waitingFor: req, note: "This op needs Will's answer in the UI (checklist, measurement, approval or yes/no)." };
  const op = p.processes.get(run.processId, run.processVersion)?.ops.find((o) => o.id === req.opId);
  if (op?.kind === "cut") {
    p.runs.notice("info", `Ready to start ${op.label}: ${op.title}`, req.blockedBy.length ? `Blocked: ${req.blockedBy.join("; ")}` : "Press Start when the machine and stock are ready.", runTopic(run.id));
    return { runId: run.id, request: req, note: "Cuts are only started by Will. I asked Will to press Start." };
  }
  if (req.blockedBy.length) return { runId: run.id, request: req, note: `Blocked: ${req.blockedBy.join("; ")}` };
  if (req.warnings.length) {
    p.runs.notice("warning", `Check before ${op?.label ?? req.opId}: ${op?.title ?? ""}`, req.warnings.join(" "), runTopic(run.id));
    return { runId: run.id, request: req, note: `Will has to confirm this step first (it assumes things that may not hold): ${req.warnings.join(" ")} I asked Will to start it in the UI.` };
  }
  if (holder) {
    const refusal = p.lock.require(holder);
    if (refusal) throw new Error(refusal);
  }
  await p.runs.startOp(run.id, req.piece, req.opId, actor);
  return { runId: run.id, started: { piece: req.piece, opId: req.opId }, note: "Started; its plan waits for Will's approval in the UI." };
}

/** A Part's file from its working copy, as numbered text lines (binary files: size only). */
export function readPartFile(p: Projects, partId: string, path: string, offset: number, limit: number) {
  const bytes = p.parts.readWorking(partId, path);
  const head = bytes.subarray(0, 8192);
  if (head.includes(0)) return { partId, path, size: bytes.length, binary: true, note: "Binary file (CAD, image...): no text to show" };
  const lines = bytes.toString("utf8").split(/\r?\n/);
  const slice = lines.slice(offset, offset + limit);
  return {
    partId,
    path,
    size: bytes.length,
    md5: createHash("md5").update(bytes).digest("hex"),
    totalLines: lines.length,
    offset,
    lines: slice.map((l, i) => `${offset + i + 1}: ${l}`),
    truncated: offset + slice.length < lines.length,
  };
}

const partFileSchema = {
  path: z.string().min(1).describe("Path inside the Part, as the Part's file list shows it, e.g. menorah-setup2-probe-v2.nc or gcode/op1.nc"),
  offset: z.number().int().min(0).default(0).describe("First line (0-based)"),
  limit: z.number().int().min(1).max(3000).default(400).describe("Max lines to return"),
};

const WCS_SLOTS = ["G54", "G55", "G56", "G57", "G58", "G59"] as const;

const processPatchFields = {
  name: z.string().trim().min(1).max(120).optional().describe("The process's name"),
  steps: z
    .array(
      z.object({
        id: z.string().describe("The step's op id (from process_get)"),
        set: z
          .record(z.string(), z.unknown())
          .optional()
          .describe("Op fields to replace, e.g. {title}, {notes}, {checklist}, {file}, {passIf: [{label, expr}]}, {changes: [{target, expr, label}]}, {features}, {setupId}, {requires}, {setsOrigin: [\"x\", \"y\", \"z\"]} (Will sets the setup's work origin on these axes in this step). id and kind can't change; the label (A1, B2, Step 3) comes from the step's place."),
        remove: z.boolean().optional().describe("Delete the step"),
      }),
    )
    .max(60)
    .optional(),
  add: z
    .array(
      z.object({
        after: z.string().optional().describe("Op id the new step goes after; omit to put it first"),
        op: z.record(z.string(), z.unknown()).describe("A whole op: id (new, unique), kind, title, setupId, requires, passIf, notes, and the kind's own fields (as process_get shows them)"),
      }),
    )
    .max(20)
    .optional(),
  order: z.array(z.string()).optional().describe("Every step id, in the new order"),
  setups: z
    .array(z.object({ id: z.string(), name: z.string().trim().min(1).optional(), wcs: z.enum(WCS_SLOTS).optional(), clearanceZ: z.number().max(0).optional().describe("Machine Z the setup's moves retract to, e.g. -3") }))
    .optional()
    .describe("Rename a setup, change its WCS slot or its clearance height, by id"),
};

/** The Part's current process in full (every op with all its fields), for patching. */
function processFull(p: Projects, partId: string) {
  const proc = p.processes.forPart(partId)[0];
  if (!proc) return { partId, process: undefined, note: "This Part has no process yet. Draft one (Steps → Draft steps from this Part's files) or add steps with process_update." };
  return { partId, process: { id: proc.id, name: proc.name, version: proc.version, setups: proc.setups, ops: proc.ops }, problem: p.parts.processError(partId) };
}

/** Patch the Part's current process and save it as a new version (same checks as the Steps editor's Save). */
async function updateProcess(p: Projects, partId: string, patch: ProcessPatch, by: ProcessEditor) {
  const cur = p.processes.forPart(partId)[0];
  if (!cur) throw new Error("This Part has no process to change yet. Make one first (Steps → Draft steps from this Part's files).");
  const next = patchProcess(cur, patch);
  // AI edits name every value a step they touch produces (Will reads names, not keys)
  const touched = new Set([...(patch.steps ?? []).filter((x) => !x.remove).map((x) => x.id), ...(patch.add ?? []).map((a) => String(a.op["id"]))]);
  const unnamed = next.ops.filter((o) => touched.has(o.id)).flatMap((o) => {
    const keys = unlabelledValues(o);
    return keys.length ? [`Step ${o.id} (${o.title}) has values without a name: ${keys.join(", ")}. Give each one a label, e.g. labels: { ${keys[0]}: "Bar top Z" }.`] : [];
  });
  if (unnamed.length) throw new Error(`Not saved. ${unnamed.join(" ")}`);
  try {
    const saved = await saveProcessChecked(p, next, by);
    const behind = p.runs.open().filter((r) => r.processId === saved.id && r.processVersion < saved.version);
    return {
      saved: true,
      version: saved.version,
      unchanged: saved.version === cur.version,
      steps: saved.ops.length,
      note: behind.length ? `Open runs move to v${saved.version} (steps already done stay done; a run with a step running moves after it ends): ${behind.map((r) => `${r.name} (was v${r.processVersion})`).join(", ")}.` : undefined,
    };
  } catch (e) {
    if (e instanceof ProcessError) throw new Error(`Not saved. ${e.issues.join(" ")}`);
    throw e;
  }
}

// ---------------------------------------------------------------------------
// Copilot
// ---------------------------------------------------------------------------

export function copilotProjectTools(p: Projects, v: ProjectViews): CopilotTool[] {
  const partFor = (conversationId: string) => p.agents.partOf(conversationId) ?? p.agents.openPart;
  const tool = <S extends z.ZodType>(name: string, description: string, schema: S, fn: (input: z.output<S>, conversationId: string) => Promise<unknown>): CopilotTool => ({
    name,
    description,
    schema,
    call: (input, ctx) => run(() => fn(parse(schema, input), ctx.conversationId)),
  });
  return [
    tool("get_part_context", "The open part's full context: brief (PART.md), design decisions, learned facts, files, the process (setups and ops) and its runs.", z.object({ partId: z.string().optional() }), async (i, conv) => {
      const id = i.partId ?? partFor(conv);
      if (!id) throw new Error("No part is open. Ask Will to open one.");
      return v.partContext(id);
    }),
    tool(
      "read_part_file",
      "Content of a file in the Part (G-code, README, PART.md, process.yaml, notes...), from the controller's copy of its repo, as numbered lines, with its md5. Defaults to the open Part. Nothing to approve.",
      z.object({ partId: z.string().optional(), ...partFileSchema }),
      async (i, conv) => {
        const id = i.partId ?? partFor(conv);
        if (!id) throw new Error("No part is open. Ask Will to open one, or pass partId.");
        return readPartFile(p, id, i.path, i.offset, i.limit);
      },
    ),
    tool(
      "process_get",
      "The open Part's saved process in full: every setup and step with all its fields (ids, kinds, files, checklists, measurements, expressions). Read it before process_update.",
      z.object({ partId: z.string().optional() }),
      async (i, conv) => {
        const id = i.partId ?? partFor(conv);
        if (!id) throw new Error("No part is open. Ask Will to open one, or pass partId.");
        return processFull(p, id);
      },
    ),
    tool(
      "process_update",
      `Change the open Part's saved process when Will asks: A probe step's built-in routine is one of ${ROUTINE_IDS.join(", ")} (centerXY finds a round boss or bore centre), checked when it saves. edit, add, remove or reorder steps, rename setups or change their work origin (WCS slot) or clearance height (clearanceZ, machine Z). Every value a step produces needs a human name: labels: { top_z: \"Bar top Z\" }. A cut whose file stores probe touches in work origin slots declares them: stores: { crown_x55: { label: \"Crown height at X55, A0°\", from: \"G59.Z\" } }; they are read back when the file ends. Saved at once as a new version (process.yaml committed on the controller branch, same checks as the Steps editor; a change that wouldn't load is refused with the problem). Open runs of the process move to the new version, keeping the steps already done. Doesn't move the machine.`,
      z.object({ partId: z.string().optional(), ...processPatchFields }),
      async (i, conv) => {
        const id = i.partId ?? partFor(conv);
        if (!id) throw new Error("No part is open. Ask Will to open one, or pass partId.");
        const { partId: _ignored, ...patch } = i;
        return updateProcess(p, id, patch, "copilot");
      },
    ),
    tool("get_run_status", "Status of a run: current piece and op, what it is waiting for, piece progress, ETA, and whether a newer process version exists.", z.object({ runId: z.string().optional() }), async (i, conv) => v.runView(v.resolveRun(i.runId, partFor(conv)))),
    tool(
      "get_traveler",
      "A piece's traveler: every op's status, values, measurements vs tolerance, align rounds, offset changes, the file that ran (path, md5, commit) and gate results. Defaults to the current piece.",
      z.object({ runId: z.string().optional(), piece: z.number().int().min(1).optional() }),
      async (i, conv) => v.travelerView(v.resolveRun(i.runId, partFor(conv)), i.piece),
    ),
    tool(
      "record_fact",
      "Write a learned fact into the part (facts.md, committed on the controller branch), e.g. 'T2 finishes 0.13 under on the stem; bias -0.065/side'. Tag it (tool:T2, feature:stem_d, fixture:rotary).",
      z.object({ text: z.string().min(3).max(1000), tags: z.array(z.string()).max(12).default([]), partId: z.string().optional() }),
      async (i, conv) => {
        const id = i.partId ?? partFor(conv);
        if (!id) throw new Error("No part is open");
        return p.parts.addFact(id, i.text, i.tags, "copilot");
      },
    ),
    tool(
      "propose_adjustment",
      "Propose offset changes for the current op of a run (e.g. finish allowance as a G55.Z shift). Shown to Will as a diff; applied with G10 L20 only after Will approves. Needs the AI lock.",
      adjustmentSchema,
      async (i, conv) => proposeAdjustment(p, v, i, "copilot", p.agents.holderFor(conv), partFor(conv)),
    ),
    tool(
      "run_mark_op",
      "Tell the run a step was done outside it (by your own plan without forOp, by hand, or found already done), or should be skipped. Unless Settings lets agents mark steps themselves, Will confirms it in the Now bar; then the run records it and moves on (the result says which). Use it when the run's current step is behind what really happened.",
      z.object({
        opId: z.string().min(1),
        status: z.enum(["passed", "skipped"]).describe("passed = it was done; skipped = leave it out"),
        reason: z.string().min(3).max(300).describe("What was done and how (e.g. 'Centre found by hand at G55 X-151.02 Y-96.10'), or why skip"),
        runId: z.string().optional(),
        piece: z.number().int().min(1).optional(),
      }),
      async (i) => {
        const r = await p.runs.mark(i.opId, i.status, i.reason, "copilot", { runId: i.runId, piece: i.piece });
        return r.marked ? { marked: r, note: `Recorded as ${i.status}; the run moved on.` } : { asked: r, note: "Waiting for Will to confirm in the Now bar." };
      },
    ),
    tool(
      "run_start_from",
      "Jump a run in at a step: every unfinished earlier step on the piece is recorded as done (or skipped) in one go, and the run moves to this step (a machine step still waits for Start). Use it when Will says the earlier steps are already done (\"we did 1-4, start at 5\"). Only works when Settings lets agents mark steps; otherwise it says so: then tell Will to open the step (Part → Steps → ▶ Run on it) and press \"Start here\". No open run? Will starts one there with the same button.",
      z.object({
        opId: z.string().min(1),
        earlier: z.enum(["passed", "skipped"]).default("passed").describe("How to record the earlier steps: passed = done already; skipped = not needed"),
        reason: z.string().max(300).optional().describe("What was done before (recorded on the earlier steps)"),
        runId: z.string().optional(),
        piece: z.number().int().min(1).optional(),
      }),
      async (i, conv) => {
        const run = v.resolveRun(i.runId, partFor(conv));
        const piece = i.piece ?? run.cursor?.piece ?? run.pieces.find((t) => t.status !== "done" && t.status !== "scrapped")?.pieceNo ?? 1;
        const r = await p.runs.startFrom(run.id, piece, i.opId, i.earlier, "copilot", i.reason);
        return { runId: run.id, piece, at: i.opId, markedEarlier: r.marked };
      },
    ),
    tool(
      "run_redo_from",
      "Redo a run from a step: that step and every later one on the piece start over (old results stay in the log), and the run moves to it. Use it when Will scraps the work or says a step has to be done again (\"it cut too deep, redo from the probe\"). Reopens a finished or ended run. Doesn't move the machine.",
      z.object({ opId: z.string().min(1), runId: z.string().optional(), piece: z.number().int().min(1).optional() }),
      async (i, conv) => {
        const run = v.resolveRun(i.runId, partFor(conv));
        const piece = i.piece ?? run.cursor?.piece ?? 1;
        const r = await p.runs.redoFrom(run.id, piece, i.opId, "copilot");
        return { runId: run.id, piece, at: i.opId, reset: r.reset };
      },
    ),
    tool(
      "run_set_aside",
      "Will is doing something else now (\"stop that\", \"forget the run for now\"): pause every active run where it is and drop your waiting run requests. Never moves or stops the machine; a step already running keeps going (a running plan is stopped with Stop, by Will). Resume is Will's, in the Part.",
      z.object({}),
      async () => p.runs.setAside("copilot"),
    ),
    tool(
      "run_next_op",
      "Move the run forward: for a probe/align op whose requirements hold, start it (its plan goes to Will for approval). Never starts a cut: for cuts it asks Will to press Start. Reports what the op is waiting for otherwise.",
      z.object({ runId: z.string().optional() }),
      async (i, conv) => runNextOp(p, v, i.runId, "copilot", p.agents.holderFor(conv), partFor(conv)),
    ),
  ];
}

export function copilotAgentHooks(p: Projects, v: ProjectViews): CopilotAgentHooks {
  return {
    current: () => p.agents.current(),
    created: (id) => p.agents.created(id),
    system: (id) => v.systemText(p.agents.partOf(id)),
    context: (id) => v.turnContext(p.agents.partOf(id) ?? p.agents.openPart),
    beforePropose: (id) => p.lock.require(p.agents.holderFor(id)),
  };
}

// ---------------------------------------------------------------------------
// MCP
// ---------------------------------------------------------------------------

export function mcpHolder(who: McpTokenRecord): AiHolder {
  return { kind: "mcp", tokenId: who.id, name: who.name };
}

export function mcpProjectTools(p: Projects, v: ProjectViews): McpTool[] {
  const tool = <S extends z.ZodObject>(name: string, description: string, schema: S, fn: (input: z.output<S>, who: McpTokenRecord | undefined) => Promise<unknown>): McpTool => ({
    name,
    description,
    schema,
    call: (input, who) => run(() => fn(parse(schema, input), who)),
  });
  return [
    tool("part_list", "Parts on this controller (git repos): id, name, origin, HEAD, commits behind/ahead.", z.object({}), async () => p.parts.list()),
    tool("part_get_context", "A part's brief, decisions, learned facts, files, process (setups, ops) and runs.", z.object({ partId: z.string() }), async (i) => v.partContext(i.partId)),
    tool(
      "part_sync",
      "Fetch the part's upstream branch and (unless pull=false) pull it. Returns the diff summary (commits, changed files, active-run ops affected). A pull never changes the op in progress; changed files used by remaining ops create a new process version that Will chooses to adopt.",
      z.object({ partId: z.string(), pull: z.boolean().default(true) }),
      async (i) => {
        const updates = await p.parts.fetch(i.partId);
        if (!i.pull || updates.commits.length === 0) return { updates, pulled: false };
        const r = await p.parts.pull(i.partId);
        const runs = p.runs.open().filter((x) => x.partId === i.partId && r.process && x.processId === r.process.id && x.processVersion < r.process.version);
        return {
          updates: r.updates,
          pulled: true,
          mode: r.mode,
          process: r.process ? { id: r.process.id, version: r.process.version, newVersion: r.newVersion } : undefined,
          processError: r.processError,
          runsOnOlderVersion: runs.map((x) => ({ runId: x.id, name: x.name, version: x.processVersion })),
        };
      },
    ),
    tool("part_read_file", "Content of a file in a part (G-code, README, process.yaml...), as numbered lines, with its md5.", z.object({ partId: z.string(), ...partFileSchema }), async (i) =>
      readPartFile(p, i.partId, i.path, i.offset, i.limit),
    ),
    tool("process_get", "A part's saved process in full (setups, every step with all its fields), for process_update.", z.object({ partId: z.string() }), async (i) => processFull(p, i.partId)),
    tool(
      "process_update",
      `Change a part's saved process: A probe step's built-in routine is one of ${ROUTINE_IDS.join(", ")} (centerXY finds a round boss or bore centre), checked when it saves. edit, add, remove or reorder steps, rename setups or change their work origin (WCS slot) or clearance height (clearanceZ, machine Z). Every value a step produces needs a human name (labels: { key: \"Bar top Z\" }); a cut whose file stores probe touches in work origin slots declares them (stores: { key: { label, from: \"G59.Z\" } }). Saved as a new version (committed), with the Steps editor's checks.`,
      z.object({ partId: z.string(), ...processPatchFields }),
      async (i) => {
        const { partId, ...patch } = i;
        return updateProcess(p, partId, patch, "mcp");
      },
    ),
    tool("part_note", "Leave a note/fact in the part (facts.md on the controller branch).", z.object({ partId: z.string(), text: z.string().min(3).max(1000), tags: z.array(z.string()).max(12).default([]) }), async (i) =>
      p.parts.addFact(i.partId, i.text, i.tags, "mcp"),
    ),
    tool("run_status", "A run's status (default: the most relevant open run): cursor, waiting requests, progress, ETA.", z.object({ runId: z.string().optional(), partId: z.string().optional() }), async (i) => v.runView(v.resolveRun(i.runId, i.partId))),
    tool("traveler_get", "A piece's traveler (default: current piece): op statuses, values, measurements, align rounds, offsets applied, files run.", z.object({ runId: z.string().optional(), piece: z.number().int().min(1).optional() }), async (i) =>
      v.travelerView(v.resolveRun(i.runId, undefined), i.piece),
    ),
    tool(
      "run_mark_op",
      "Mark a run's step done (it was done outside the run: by your own plan, by hand, or found already done) or skipped. Unless Settings lets agents mark steps themselves, Will confirms it in the Now bar first (the result says which).",
      z.object({
        opId: z.string().min(1),
        status: z.enum(["passed", "skipped"]).describe("passed = it was done; skipped = leave it out"),
        reason: z.string().min(3).max(300).describe("What was done and how, or why skip"),
        runId: z.string().optional(),
        piece: z.number().int().min(1).optional(),
      }),
      async (i) => {
        const r = await p.runs.mark(i.opId, i.status, i.reason, "mcp", { runId: i.runId, piece: i.piece });
        return r.marked ? { marked: r } : { asked: r, note: "Waiting for Will to confirm in the Now bar." };
      },
    ),
    tool(
      "measure_record",
      "Record measurements for a measure op waiting at the run's cursor (feature name -> value in mm/deg). Gates are evaluated like a measurement typed in the UI.",
      z.object({ runId: z.string(), piece: z.number().int().min(1), opId: z.string(), values: z.record(z.string(), z.number()) }),
      async (i) => {
        const rec = await p.runs.measure(i.runId, i.piece, i.opId, i.values, "mcp");
        return { status: rec.status, measurements: rec.measurements.map((m) => ({ ...m, deviation: Number(fmtNum(m.value - m.nominal, 4)) })), gates: rec.gateResults };
      },
    ),
  ];
}
