/**
 * Session drafter (M4): a selected span of the timeline -> setups and ops.
 *
 * - The span starts with a manual "Load and clamp the stock" step.
 * - File plays become cut ops (the library file id/md5 is kept so save can copy it into the Part).
 * - Probe plans become probe ops with the same steps; typed probes become a probe op from the lines.
 * - A gap followed by a new zero (a probe or a zeroing offset write) starts a new setup with a
 *   guessed manual "Flip the part" step ("Z parked, 6 min gap").
 * - A typed `G10 L20 … Z<n>` with a number becomes a placeholder op plus the question "At 10:58 you
 *   lowered Z by 0.15 mm by hand. Where did 0.15 come from?" (measured / fixed / once; see draftModel).
 * - Jogs, reads and other MDI lines are left out, listed in plain words.
 */
import type { CaptureSpec, DraftOp, Op, PlanInput, ProcessDraft, Requirement, Setup, StepInput, WcsSlot } from "@spindlemate/protocol";
import { IDLE_HOMED, addSharedWcsQuestions, clock, cutOp, dop, manualOp, newCtx, newDraftId, probePlanOp, setup, src, type DraftCtx, type Drafted } from "./draftModel.js";
import { fmt, signed, stem, storedWcs } from "./gcodeText.js";
import { probeLinesToPlan } from "./probePlan.js";
import { nameTitle } from "./repoDraft.js";
import { toSessionItems, type TimelineEntry } from "./timeline.js";

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);

function wcsOfDiffs(diffs: { target: string }[]): WcsSlot | undefined {
  for (const d of diffs) {
    const m = /^(G5[4-9])\.[XYZ]$/.exec(d.target);
    if (m) return m[1] as WcsSlot;
  }
  return undefined;
}

/** Copy a plan's steps, giving each G38 step a probe capture. */
function copyPlan(title: string, steps: StepInput[], at: number): PlanInput | undefined {
  const names = new Map<string, number>();
  const out: StepInput[] = [];
  for (const s of steps) {
    if (!s.gcode.length) continue;
    const step: StepInput = { description: s.description || s.gcode.join(" "), gcode: [...s.gcode] };
    const g38 = s.gcode.find((g) => /\bG\s*38\.[2-5]\b/i.test(g));
    if (g38) {
      const words = [...g38.toUpperCase().matchAll(/\b([XYZ])\s*([-+]?\d*\.?\d+)/g)].sort((a, b) => Math.abs(Number(b[2])) - Math.abs(Number(a[2])));
      const axis = (words[0]?.[1] ?? "Z").toLowerCase() as "x" | "y" | "z";
      const k = `probe_${axis}`;
      const n = (names.get(k) ?? 0) + 1;
      names.set(k, n);
      const capture: CaptureSpec = { kind: "probe", name: n === 1 ? k : `${k}_${n}`, axis };
      step.capture = capture;
    }
    out.push(step);
  }
  if (!out.length || out.length > 40) return undefined;
  return { title, summary: `The probe plan you ran at ${clock(at)}, step for step.`, steps: out };
}

class SessionBuilder {
  ops: DraftOp[] = [];
  setups: Setup[] = [];
  wcsKnown = new Set<string>();
  ctx: DraftCtx = newCtx();
  questions: ProcessDraft["questions"] = [];
  leftOut: string[] = [];
  private n = 0;

  constructor() {
    this.setups.push(setup("setup1", "Setup 1", "G54"));
  }

  get cur(): Setup {
    return this.setups[this.setups.length - 1]!;
  }

  nextId(): string {
    this.n += 10;
    return `op${this.n}`;
  }

  hasWork(): boolean {
    return this.ops.some((o) => o.op.setupId === this.cur.id && (o.op.kind === "cut" || o.op.kind === "probe"));
  }

  newSetup(): Setup {
    const s = setup(`setup${this.setups.length + 1}`, `Setup ${this.setups.length + 1}`, this.cur.wcs);
    this.setups.push(s);
    return s;
  }

  add(op: Op, source: DraftOp["source"], guess = false): Op {
    this.ops.push(dop(op, source, guess));
    return op;
  }

  zeroes(slot: WcsSlot | undefined): void {
    if (!slot) return;
    if (!this.wcsKnown.has(this.cur.id)) {
      this.cur.wcs = slot;
      this.wcsKnown.add(this.cur.id);
    }
  }

  cutRequires(): Requirement[] {
    const p = [...this.ops].reverse().find((o) => o.op.setupId === this.cur.id && o.op.kind === "probe")?.op.id;
    return p ? [...IDLE_HOMED, { kind: "op_passed", op: p }] : [...IDLE_HOMED];
  }

  lastCut(): Op | undefined {
    return [...this.ops].reverse().find((o) => o.op.kind === "cut")?.op;
  }
}

/** Draft a process from a span of the session timeline (origin session). */
export function draftFromSession(entries: TimelineEntry[], span: { from: number; to: number }, opts: { name?: string | undefined } = {}): Drafted {
  const sel = entries.filter((e) => e.at >= span.from && e.at <= span.to);
  const b = new SessionBuilder();
  const start = sel[0]?.at ?? span.from;
  b.add(manualOp(b.nextId(), b.cur.id, "Load and clamp the stock", ["Load and clamp the stock"], "Before the first probe."), [src.session(start, "Start of the session")]);
  const fileNames = sel.flatMap((e) => (e.data.kind === "file" ? [e.data.name] : []));
  let gap: TimelineEntry | undefined;
  let parked = false;
  let jogs = 0;
  const reads: string[] = [];
  let mdi = 0;
  let pendingNote: string[] = [];

  /** A gap followed by a new zero: a new setup, and my guess that the part was flipped. */
  const maybeNewSetup = () => {
    if (gap && gap.data.kind === "gap" && b.hasWork()) {
      const mins = Math.round(gap.data.ms / 60_000);
      b.newSetup();
      b.add(manualOp(b.nextId(), b.cur.id, "Flip the part", ["Flip the part (or re-clamp it for the next side)"], `${parked ? "Z parked, " : ""}${mins} min gap, then a new zero.`), [src.session(gap.at, gap.text)], true);
    }
    gap = undefined;
    parked = false;
  };

  for (const e of sel) {
    const d = e.data;
    switch (d.kind) {
      case "jog":
        jogs += d.count;
        break;
      case "read":
        reads.push(...d.lines);
        break;
      case "gap":
        gap = e;
        break;
      case "home":
        break;
      case "mdi":
        if (d.park) parked = true;
        else mdi++;
        break;
      case "other":
        if (!e.minor) b.leftOut.push(`${e.text.toLowerCase()} at ${clock(e.at)}`);
        break;
      case "toolchange":
        pendingNote.push(d.calibrate ? `You measured the tool by hand (M491) at ${clock(e.at)}.` : `${e.text} typed at ${clock(e.at)}.`);
        break;
      case "plan": {
        if (d.status !== "done" && d.status !== "running") {
          b.leftOut.push(`a ${d.status} plan at ${clock(e.at)} ("${d.title}")`);
          break;
        }
        if (!d.probe) {
          b.leftOut.push(`the plan "${d.title}" at ${clock(e.at)}`);
          break;
        }
        const plan = copyPlan(d.title, d.steps, e.at);
        if (!plan) {
          b.leftOut.push(`the probe plan at ${clock(e.at)} (its steps weren't recorded)`);
          break;
        }
        maybeNewSetup();
        const slot = wcsOfDiffs(d.diffs) ?? storedWcs(plan.steps.flatMap((s) => s.gcode).join("\n"), b.cur.wcs)[0];
        b.zeroes(slot);
        b.add(probePlanOp(b.nextId(), b.cur.id, d.title, plan, "Same moves as in the session; checks the probe first."), [src.session(e.at, e.detail ? `${e.text} · ${e.detail}` : e.text)]);
        break;
      }
      case "probe": {
        const conv = probeLinesToPlan(d.lines, { title: "Probe (typed in MDI)", summary: `The probe lines you typed at ${clock(e.at)}.`, start: b.cur.wcs });
        if (!conv) break;
        maybeNewSetup();
        b.zeroes(wcsOfDiffs(d.diffs) ?? conv.zeroes[0]);
        b.add(probePlanOp(b.nextId(), b.cur.id, "Probe (typed in MDI)", conv.plan, "Made from the probe lines you typed."), [src.session(e.at, d.lines.join(" · "))]);
        break;
      }
      case "offset": {
        if (!d.typed) {
          b.leftOut.push(`an offset change from outside this controller at ${clock(e.at)}`);
          break;
        }
        const axis = (["Z", "X", "Y"].find((a) => d.values[a] !== undefined) ?? "Z") as "X" | "Y" | "Z";
        const number = Object.values(d.values).some((v) => v !== 0);
        const slot = wcsOfDiffs(d.diffs) ?? (d.slot as WcsSlot | undefined);
        if (!number) {
          maybeNewSetup();
          b.zeroes(slot);
          b.add(manualOp(b.nextId(), b.cur.id, `Set ${slot ?? b.cur.wcs} ${Object.keys(d.values).join(" ")} zero here`, ["Jog to the zero point", `Send ${d.line}`], `You did this by hand at ${clock(e.at)}.`), [src.session(e.at, d.line)]);
          break;
        }
        const diff = d.diffs.find((x) => x.target.endsWith(`.${axis}`) && x.before !== undefined && x.after !== undefined);
        const delta = diff ? diff.after! - diff.before! : d.values[axis]!;
        const amt = fmt(Math.abs(delta), 3);
        const dir = delta < 0 ? "lowered" : "raised";
        const id = b.nextId();
        const adjustId = `op${Number(id.slice(2)) + 5}`;
        const afterId = b.ops[b.ops.length - 1]?.op.id;
        const lastCut = b.lastCut();
        const feature = lastCut && /\bfac(e|ing)\b/i.test(`${lastCut.title} ${lastCut.kind === "cut" ? lastCut.file : ""}`) ? "thickness" : "size";
        b.add(manualOp(id, b.cur.id, `${dir === "lowered" ? "Lower" : "Raise"} ${axis} ${amt} mm (where from?)`, [`${dir === "lowered" ? "Lower" : "Raise"} ${axis} by ${amt} mm, as you did at ${clock(e.at)} (${d.line})`], "Placeholder until you say where the number came from."), [src.session(e.at, e.detail ? `${d.line} · ${e.detail}` : d.line)], true);
        const qid = `q-offset-${e.id}`;
        b.questions.push({
          id: qid,
          // G10 L20 sets the work coordinate at the current position, so the typed number and the
          // resulting shift only match when the readout was 0. When they differ, quote the line.
          text:
            d.values[axis] !== undefined && Math.abs(Math.abs(d.values[axis]!) - Math.abs(delta)) > 0.001
              ? `At ${clock(e.at)} you sent ${d.line} by hand, which ${dir} the ${axis} zero by ${amt} mm. Where did that number come from?`
              : `At ${clock(e.at)} you ${dir} ${axis} by ${amt} mm by hand. Where did ${amt} come from?`,
          detail: diff ? `${diff.target} ${signed(diff.before!, 2)} → ${signed(diff.after!, 2)}` : undefined,
          opIds: [id],
          options: [
            { id: "measured", label: "I measured the part", detail: `Adds "Measure ___, expect ___" (you type the reading each time), then works out the ${axis} change from it.` },
            { id: "fixed", label: "It's the same every time", detail: `A fixed ${signed(delta, 3)} mm adjustment, applied after asking.` },
            { id: "once", label: "Only this once", detail: "Leave it out of the steps." },
          ],
          recommended: "measured",
          answer: undefined,
        });
        b.ctx.questions[qid] = {
          kind: "offset",
          baseId: id,
          adjustId,
          afterId,
          setupId: b.cur.id,
          at: e.at,
          delta,
          axis,
          target: !slot || slot === b.cur.wcs ? `wcs.${axis}` : `${slot}.${axis}`,
          feature,
          line: d.line,
        };
        break;
      }
      case "file": {
        gap = undefined;
        parked = false;
        const path = `gcode/${d.name}`;
        if (d.libraryId && d.md5) b.ctx.files[path] = { kind: "library", libraryId: d.libraryId, md5: d.md5, name: d.name, rewrite: undefined };
        if (!b.wcsKnown.has(b.cur.id)) {
          const w = (d.wcs.filter((x) => x !== "G54")[0] ?? (d.wcs.length ? "G54" : undefined)) as WcsSlot | undefined;
          if (w) b.cur.wcs = w;
        }
        let title = nameTitle(d.name, fileNames);
        if (d.again) {
          const z = d.afterOffset;
          const where = z && z.before !== undefined && z.after !== undefined && /\.Z$/.test(z.target) ? (z.after < z.before ? " at the lowered Z" : " at the raised Z") : "";
          title = `${title} again${where}`;
        }
        const tc = d.toolChanges.length ? `${d.tools[0] !== undefined ? `T${d.tools[0]}, then ` : ""}${d.toolChanges.map((t) => (t.tool !== undefined ? `T${t.tool}` : "another tool")).join(", then ")} at a tool-change prompt.` : undefined;
        const notes = [tc, ...pendingNote, d.libraryId ? undefined : `${d.name} wasn't found in the library; add it before saving.`].filter(Boolean).join(" ") || undefined;
        pendingNote = [];
        b.add(cutOp(b.nextId(), b.cur.id, title, path, b.cutRequires(), notes), [src.session(e.at, e.detail ? `${e.text} · ${e.detail}` : e.text)]);
        break;
      }
    }
  }
  if (jogs) b.leftOut.unshift(`${jogs} ${plural(jogs, "jog move", "jog moves")}`);
  if (reads.length) {
    const uniq = [...new Set(reads)];
    b.leftOut.splice(jogs ? 1 : 0, 0, reads.length === 1 ? `a ${reads[0]} read` : `${reads.length} reads (${uniq.join(", ")})`);
  }
  if (mdi) b.leftOut.push(`${mdi} other MDI ${plural(mdi, "line", "lines")}`);
  if (pendingNote.length) b.leftOut.push(...pendingNote.map((n) => n.replace(/\.$/, "")));

  const common = fileNames.length ? stem(fileNames[0]!).split(/[-_ ]+/)[0] : undefined;
  const sameStart = common && fileNames.every((n) => n.toLowerCase().startsWith(common.toLowerCase()));
  const name = opts.name ?? (sameStart && common ? common[0]!.toUpperCase() + common.slice(1) : `Session ${new Date(start).toLocaleDateString("en-CA")}`);
  const draft: ProcessDraft = {
    id: newDraftId(),
    origin: { kind: "session", from: span.from, to: span.to },
    partId: undefined,
    name,
    setups: b.setups.filter((s) => b.ops.some((o) => o.op.setupId === s.id)),
    ops: b.ops,
    questions: b.questions,
    found: undefined,
    timeline: toSessionItems(entries),
    selection: { from: span.from, to: span.to },
    leftOut: b.leftOut,
    createdAt: Date.now(),
  };
  const x: Drafted = { draft, ctx: b.ctx };
  addSharedWcsQuestions(x);
  return x;
}
