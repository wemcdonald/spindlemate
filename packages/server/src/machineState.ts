/**
 * Machine-state service: owns ToolState, ProbeState and the WCS table, detects every change to a
 * WCS entry, G92, TLO, TOOLMZ or REFMZ, attributes it to a cause, persists it, and can explain a
 * readout or build an undo plan.
 *
 * Sources (research/tool-state.md):
 *  - status `T:tool,tlo[,target]` (Kernel.cpp:448-458), every poll: active tool + live TLO.
 *  - `$#` (SimpleShell.cpp:1414-1481): WCS table, G92, `[TL0:z]`.
 *  - `M498` (ATCHandler.cpp:2744-2750): TOOL, TLO, TOOLMZ, REFMZ (EEPROM copies, kept in RAM).
 *  - `$G`: active WCS.
 *  - status `C:model,FuncSetting,...` (Kernel.cpp:530-547): FuncSetting bit 0 = A homing enabled.
 *  - `config-get sd coordinate.*` (Configurator.cpp:30-60), once per connection: rotary module
 *    position (research/rotary.md). The firmware can't report whether the module is mounted.
 *  - text `ERROR: ... Probe dead or not set ...` (M492.3, also the check at the end of M491/M6 for a
 *    probe tool) and alarm 12: probe signal check failed.
 *  - `[PRB:x,y,z:1]` answering a G38.2/.3 sent by us: a known surface (top or side face) for the
 *    safety checker, kept until anything could make it wrong (see `surfaces`).
 *
 * Reads `$#` + `M498` + `$G` on connect, every `idlePollMs` while Idle (never during a job or an
 * upload), and once the machine is Idle after any command that can change offsets or tools.
 */
import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import {
  EMPTY_ROTARY_STATE,
  PROBE_DEAD_RE,
  parseProbeLine,
  ROTARY_CONFIG_KEYS,
  configNumber,
  decodeFuncSetting,
  parseConfigGet,
  rotaryGeometry,
  parseActiveWcs,
  parseM498,
  parseOffsets,
  parseProbeCheck,
  probeKindOf,
  type ConnectionState,
  type KnownSurface,
  type MachineStatus,
  type OffsetChange,
  type OffsetDiff,
  type Plan,
  type PlanInput,
  type ProbeState,
  type ReadoutExplanation,
  type RotaryConfig,
  type RotaryState,
  type SafetySnapshot,
  type StepInput,
  type ToolState,
  type WcsOffset,
  WORK_ORIGINS,
} from "@spindlemate/protocol";
import type { CommandSource } from "./driver.js";
import type { ProbeStateSource } from "./snapshot.js";
import type { Store } from "./store.js";
import { OpenTopics, type NoticeEvents, type NoticeLevel } from "./notices.js";

/** The slice of MachineDriver this service needs. */
export interface MachineStateDriver {
  readonly connection: ConnectionState;
  readonly lastStatus: MachineStatus | undefined;
  readonly uploading: boolean;
  command(line: string, source: CommandSource, opts?: { expectReply?: boolean }): Promise<string[]>;
  on(event: "status", fn: (s: MachineStatus) => void): unknown;
  on(event: "connection", fn: (c: ConnectionState) => void): unknown;
  on(event: "sent", fn: (line: string, source: CommandSource) => void): unknown;
  on(event: "text", fn: (line: string) => void): unknown;
}

/** The slice of PlanService this service needs. */
export interface MachineStatePlans {
  readonly active: Plan | undefined;
  submit(input: PlanInput, source: "ui"): Promise<Plan>;
}

export interface MachineStateOptions {
  /** Re-read the tables this often while Idle. */
  idlePollMs: number;
  /** A command sent up to this long before the old value was last seen can still explain a change (reply latency). */
  causeSlackMs: number;
  /** Wait this long after a relevant command before re-reading (if the machine is already Idle). */
  settleMs: number;
  /** A tool number that changed without a tool change or measure warns after this long, unless one follows. */
  unmeasuredGraceMs: number;
}

export const DEFAULT_MACHINE_STATE_OPTIONS: MachineStateOptions = { idlePollMs: 10_000, causeSlackMs: 2_000, settleMs: 300, unmeasuredGraceMs: 10_000 };

export interface MachineStateDeps {
  driver: MachineStateDriver;
  store: Store;
  plans: MachineStatePlans;
  options?: Partial<MachineStateOptions>;
}

export interface MachineStateEvents extends NoticeEvents {
  toolState: [ToolState, ProbeState];
  rotary: [RotaryState];
  offsetChange: [OffsetChange];
}

/** Toast topics: the tool in the spindle hasn't been measured; the probe failed its signal check. */
const UNMEASURED = "tool:unmeasured";
const PROBE_DEAD = "probe:dead";

type Axis = "x" | "y" | "z" | "a";

/** Commands that can change offsets, TLO/REFMZ/TOOLMZ, the active tool or the active WCS. */
const RELEVANT = /G\s*0*10(?![\d.])|G\s*0*92|M\s*0*6(?![\d.])|M\s*49[0-3]|T\s*-?\d|^play\b|G\s*0*38|M\s*495|M\s*480|^\$H|G\s*0*28|G\s*0*5[4-9]/i;
/** Lines after which no known surface can be trusted: unlock, homing, reset, a tool change or measure, a relabel, a job, a config change. */
const FORGETS_SURFACES = /^\$X\b|^\$H|G\s*0*28\.2|^<reset>|M\s*0*6(?![\d.])|M\s*0*49[013](?!\d)|^play\b|^config-(set|load|default|restore)\b|^upload\b/i;
/** A G10 with a Z word: on the Z1 it zeroes TLO (re-bases REFMZ) without changing the tool. */
const G10_Z = /G\s*0*10(?![\d.]).*Z\s*[-+]?[\d.]/i;
/** How long after a G10 with Z a TLO change still counts as its re-base. */
const REBASE_WINDOW_MS = 10_000;
const MAX_SURFACES = 32;
/** The machine at rest this long, this long after a command: the command has finished. */
const COMMAND_SETTLED_MS = 1_000;
/** The `[PRB:…]` a G38 move prints (3 decimals); `$#` prints its repeat with 4. */
const PROBE_REPLY = /^\[PRB:-?\d+\.\d{3},-?\d+\.\d{3},-?\d+\.\d{3}:[01]\]$/;

/** Values from different sources differ in the last digit (status 3 dp, `$#` 4 dp). */
const TOL = 6e-4;
const WCS_TARGET = /^(G5[4-9](?:\.[1-3])?)\.([XYZA])$/;
const UNDO_WCS = new Set(["G54", "G55", "G56", "G57", "G58", "G59"]);

export const PROBE_FAIL_TEXT =
  "Probe signal check failed: reseat, retry, or test the probe input in diagnostics. (The firmware's M492.3 only passes within 10 s of a probe trigger, and halts with alarm 12 otherwise; clear it with $X.) A real touch clears it: measure the probe on the tool setter (M491).";

interface SentCommand {
  line: string;
  source: CommandSource;
  ts: number;
  plan: { planId: string; step: number } | undefined;
  /** When the machine was next seen at rest: it was done by then. */
  doneAt?: number;
}

const f3 = (n: number) => {
  const r = Math.round(n * 1000) / 1000;
  return (Object.is(r, -0) ? 0 : r).toFixed(3);
};
const fv = (n: number) => String(Number(f3(n)));

export class MachineStateService extends EventEmitter<MachineStateEvents> implements ProbeStateSource {
  private readonly opts: MachineStateOptions;
  private readonly values = new Map<string, { v: number; at: number }>();
  private toolState: ToolState = { tool: undefined, tlo: undefined, toolMz: undefined, refMz: undefined, refMzTool: undefined, readAt: undefined };
  private probeState: ProbeState = { registered: false, which: undefined, alive: undefined, checkedAt: undefined, message: undefined };
  private wcsTable: Partial<Record<string, WcsOffset>> = {};
  private g92: WcsOffset | undefined;
  private active: string | undefined;
  private tablesAt: number | undefined;
  /** Tool that was active when TOOLMZ was last measured (resolved once the machine settles). */
  private toolMzTool: number | undefined;
  private toolMzPending = false;
  /** An M491 (or M6 to a probe tool) was sent: once the machine has moved and settles without a probe failure, the probe is proven to work. */
  private probeMeasure: { seenBusy: boolean } | undefined;
  /** A G38 probe move was sent and its `[PRB:…]` reply hasn't come yet. */
  private probeMoveSent = false;
  /** Face a pending G38.2/.3 toward contact would touch (single-axis probes only). */
  private probeFace: KnownSurface["normal"] | undefined;
  /** Known surfaces, newest first. */
  private known: KnownSurface[] = [];
  /** Last G10 with a Z word we saw sent. */
  private g10ZAt: number | undefined;
  /** Last time the machine was at a tool change (state Tool) or was asked to measure (M491). */
  private measuredAt = 0;
  /** The tool number changed with no tool change or measure around it (M493.2 relabels only). */
  private unmeasured: { tool: number; prev: number; at: number } | undefined;
  private topics = new OpenTopics((t) => this.emit("resolved", t));
  private commands: SentCommand[] = [];
  private idleSince: number | undefined;
  private lastPlay: SentCommand | undefined;
  private jobActive = false;
  private jobEndedAt: number | undefined;
  private refreshPending = false;
  private refreshing: Promise<void> | undefined;
  private settleTimer: NodeJS.Timeout | undefined;
  private pollTimer: NodeJS.Timeout | undefined;
  private lastAlarm: number | undefined;
  private rotaryState: RotaryState = { ...EMPTY_ROTARY_STATE, config: {} };
  /** The rotary config keys have been read on this connection. */
  private rotaryRead = false;
  private rotaryReading = false;
  private readonly insert: Database.Statement;

  constructor(private readonly deps: MachineStateDeps) {
    super();
    this.opts = { ...DEFAULT_MACHINE_STATE_OPTIONS, ...(deps.options ?? {}) };
    const db = deps.store.db;
    db.exec(`CREATE TABLE IF NOT EXISTS offset_changes (
      id TEXT PRIMARY KEY, ts INTEGER NOT NULL, unexplained INTEGER NOT NULL, json TEXT NOT NULL
    ); CREATE INDEX IF NOT EXISTS offset_changes_ts ON offset_changes(ts);`);
    this.insert = db.prepare("INSERT INTO offset_changes (id, ts, unexplained, json) VALUES (?, ?, ?, ?)");
    const d = deps.driver;
    d.on("status", (s) => this.onStatus(s));
    d.on("connection", (c) => this.onConnection(c));
    d.on("sent", (l, src) => this.onSent(l, src));
    d.on("text", (l) => this.onText(l));
  }

  start(): void {
    this.stop();
    this.pollTimer = setInterval(() => {
      if (this.canRead()) void this.refresh().catch(() => undefined);
    }, this.opts.idlePollMs);
    this.pollTimer.unref();
    if (this.deps.driver.connection === "connected") this.scheduleRefresh(0);
  }

  stop(): void {
    clearInterval(this.pollTimer);
    clearTimeout(this.settleTimer);
    this.pollTimer = undefined;
    this.settleTimer = undefined;
  }

  get tool(): ToolState {
    return { ...this.toolState };
  }
  get probe(): ProbeState {
    return { ...this.probeState };
  }
  /** Active WCS name from the last `$G` read. */
  get activeWcs(): string | undefined {
    return this.active;
  }
  /** What the firmware tells us about the rotary (FuncSetting + config keys). */
  get rotary(): RotaryState {
    return { ...this.rotaryState, config: { ...this.rotaryState.config } };
  }

  /** Last WCS table read (`$#`). */
  get wcs(): Partial<Record<string, WcsOffset>> {
    return { ...this.wcsTable };
  }

  /**
   * Surfaces measured by probe touches, newest first, for the safety checker. Cleared by an alarm,
   * unlock, reset, homing, a tool change / measure / relabel, a job, a config change, a lost link,
   * a new tool number, or a TLO change that isn't a G10 re-base (in which case the surfaces keep
   * their machine Z and take the new TLO: the tool, and so the machine-frame contact, is unchanged).
   * Age is checked by the classifier (surfaceTtlMs).
   */
  get surfaces(): KnownSurface[] {
    return this.known.map((s) => ({ ...s, point: { ...s.point } }));
  }

  /**
   * The WCS's Z can't be trusted as a machine-frame height: the journal has a REFMZ change newer
   * than the last change to `<wcs>.Z`. On the Z1 any G10 with Z re-bases REFMZ, which shifts every
   * other WCS's Z readout by the old TLO.
   */
  /**
   * How far the tool setter's reference (REFMZ) has moved since `<wcs>.Z` was last set, mm: tools
   * measured since sit that much lower (positive) against that Z zero. Undefined when the journal
   * doesn't reach back to when it was set; 0 when nothing moved.
   */
  wcsZShift(wcs: string): number | undefined {
    let shift = 0;
    for (const c of this.changes({ targets: ["REFMZ", `${wcs}.Z`], limit: 500 })) {
      if (c.diffs.some((d) => d.target === `${wcs}.Z`)) return Math.round(shift * 1000) / 1000;
      for (const d of c.diffs) if (d.target === "REFMZ" && typeof d.before === "number" && typeof d.after === "number") shift += d.after - d.before;
    }
    return undefined;
  }

  /** Every work origin whose Z zero predates a tool-setter reference move of 0.05 mm or more. */
  zRebased(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const w of WORK_ORIGINS) {
      const shift = this.wcsZShift(w);
      if (shift !== undefined && Math.abs(shift) >= 0.05) out[w] = shift;
    }
    return out;
  }

  wcsZRebased(wcs: string): boolean {
    const last = this.changes({ targets: ["REFMZ", `${wcs}.Z`], limit: 1 })[0];
    return last !== undefined && !last.diffs.some((d) => d.target === `${wcs}.Z`);
  }

  private forgetSurfaces(why: string): void {
    // A probe move in flight can't produce a trusted contact after this either.
    this.probeMoveSent = false;
    this.probeFace = undefined;
    if (this.known.length === 0) return;
    this.known = [];
    this.deps.store.log("machine", "surface.forget", { why });
  }

  private addSurface(p: { x: number; y: number; z: number }, normal: KnownSurface["normal"]): void {
    const tool = this.toolState.tool;
    const tlo = this.toolState.tlo;
    if (tool === undefined || tlo === undefined) return;
    const s: KnownSurface = { point: { x: p.x, y: p.y, z: p.z }, normal, tool, tlo, at: Date.now() };
    // A new touch of the same face nearby replaces the old one.
    this.known = [s, ...this.known.filter((o) => !(o.normal === normal && Math.hypot(o.point.x - p.x, o.point.y - p.y, o.point.z - p.z) < 1))].slice(0, MAX_SURFACES);
    this.deps.store.log("machine", "surface.touch", s);
  }

  /** TLO moved: a G10-with-Z re-base keeps the surfaces (same tool); anything else forgets them. */
  private tloChanged(prev: number | undefined, next: number): void {
    if (prev === undefined || Math.abs(prev - next) <= TOL) return;
    // one G10, one re-base: the next TLO change after it is the re-base, whatever we hold
    const rebase = this.g10ZAt !== undefined && Date.now() - this.g10ZAt <= REBASE_WINDOW_MS;
    this.g10ZAt = undefined;
    if (this.known.length === 0) return;
    if (rebase) {
      this.known = this.known.map((s) => ({ ...s, tlo: next }));
      this.deps.store.log("machine", "surface.rebase", { from: prev, to: next });
    } else this.forgetSurfaces(`TLO changed ${fv(prev)} → ${fv(next)}`);
  }

  /** For the classifier snapshot: undefined until the active tool is known (probing then blocked). */
  probeSnapshot(): SafetySnapshot["probe"] {
    if (this.toolState.tool === undefined) return undefined;
    return { registered: this.probeState.registered, alive: this.probeState.alive };
  }

  // ---------------------------------------------------------------- reads

  private canRead(): boolean {
    const d = this.deps.driver;
    return d.connection === "connected" && !d.uploading && !this.jobActive && d.lastStatus?.state === "Idle";
  }

  /** Re-read `$#`, `M498` and `$G` (pure reads, allowed read-only) and diff them against what we had. */
  refresh(): Promise<void> {
    if (this.refreshing) {
      this.refreshPending = true;
      return this.refreshing;
    }
    const d = this.deps.driver;
    if ((d.connection !== "connected" && d.connection !== "stale") || d.uploading || this.jobActive) {
      this.refreshPending = true;
      return Promise.resolve();
    }
    this.refreshPending = false;
    this.refreshing = (async () => {
      try {
        const off = parseOffsets(await d.command("$#", "server"));
        const at = Date.now();
        const vals: Record<string, number | undefined> = {};
        for (const [name, o] of Object.entries(off.wcs)) {
          if (!o) continue;
          this.wcsTable[name] = o;
          vals[`${name}.X`] = o.x;
          vals[`${name}.Y`] = o.y;
          vals[`${name}.Z`] = o.z;
          vals[`${name}.A`] = o.a;
        }
        if (off.g92) {
          this.g92 = off.g92;
          vals["G92.X"] = off.g92.x;
          vals["G92.Y"] = off.g92.y;
          vals["G92.Z"] = off.g92.z;
        }
        if (off.tlo !== undefined) {
          vals["TLO"] = off.tlo;
          if (this.deps.driver.lastStatus?.tool === undefined) {
            this.tloChanged(this.toolState.tlo, off.tlo);
            this.toolState.tlo = off.tlo;
          }
        }
        let table: ReturnType<typeof parseM498> | undefined;
        try {
          table = parseM498(await d.command("M498", "server"));
        } catch {
          table = undefined;
        }
        if (table) {
          vals["TOOLMZ"] = table.toolMz;
          vals["REFMZ"] = table.refMz;
          if (table.toolMz !== undefined) this.toolState.toolMz = table.toolMz;
          if (table.refMz !== undefined) this.toolState.refMz = table.refMz;
          if (this.deps.driver.lastStatus?.tool === undefined) {
            if (table.tool !== undefined) this.setTool(table.tool);
            if (table.tlo !== undefined && off.tlo === undefined) {
              this.tloChanged(this.toolState.tlo, table.tlo);
              this.toolState.tlo = table.tlo;
            }
          }
        }
        try {
          this.active = parseActiveWcs(await d.command("$G", "server")) ?? this.active;
        } catch {
          /* keep the last known */
        }
        this.tablesAt = at;
        this.toolState.readAt = at;
        this.ingest(vals, at);
        this.emitTool();
      } finally {
        this.refreshing = undefined;
      }
      // Once per connection, after the tables (and not inside this refresh, so callers awaiting a
      // refresh get the tables without waiting for five config reads).
      if (!this.rotaryRead && !this.rotaryReading && this.canRead()) void this.readRotaryConfig().catch(() => undefined);
      if (this.refreshPending && this.canRead()) this.scheduleRefresh(this.opts.settleMs);
    })();
    return this.refreshing;
  }

  private scheduleRefresh(ms: number): void {
    clearTimeout(this.settleTimer);
    this.settleTimer = setTimeout(() => {
      this.settleTimer = undefined;
      if (this.canRead()) void this.refresh().catch(() => undefined);
      else this.refreshPending = true;
    }, ms);
    this.settleTimer.unref();
  }

  // ---------------------------------------------------------------- driver events

  private prevConnection: ConnectionState | undefined;
  private onConnection(c: ConnectionState): void {
    const prev = this.prevConnection;
    this.prevConnection = c;
    // (Re)connected: read everything, so changes made while we were away (Studio, pendant) show up.
    if (c === "connected" && prev !== "connected" && prev !== "stale") this.scheduleRefresh(this.opts.settleMs);
    if (c === "disconnected" || c === "released" || c === "busy") {
      // someone else may drive the machine while we can't see it
      this.forgetSurfaces(`link ${c}`);
      this.refreshPending = true;
      this.rotaryRead = false; // another machine (or a changed config) may answer next time
    }
  }

  private onSent(line: string, source: CommandSource): void {
    const t = line.trim();
    if (FORGETS_SURFACES.test(t)) this.forgetSurfaces(t);
    if (source === "server" && !/^play\b/i.test(line)) return; // our own reads
    if (G10_Z.test(t)) this.g10ZAt = Date.now();
    // Measuring a probe on the tool setter touches it, and the firmware's own M492.3 at the end then passes.
    if (/^M\s*0*491(?![\d.])/i.test(line.trim()) ? probeKindOf(this.toolState.tool) !== undefined : /M\s*0*6(?![\d.])/i.test(line) && /T\s*(0|9999)(?![\d.])/i.test(line)) {
      this.probeMeasure = { seenBusy: false };
    }
    if (/G\s*0*38\.[2-5]/i.test(line)) {
      this.probeMoveSent = true;
      this.probeFace = probeFace(line);
    }
    if (/M\s*0*491(?![\d.])|M\s*0*6(?![\d.])/i.test(line)) {
      this.measuredAt = Date.now();
      this.unmeasured = undefined;
      this.topics.resolve(UNMEASURED);
    }
    if (/^config-(set|load)\b/i.test(line)) this.rotaryRead = false; // re-read the rotary keys at the next refresh
    if (!RELEVANT.test(line)) return;
    const a = this.deps.plans.active;
    const step = a && (a.status === "running" || a.status === "paused") && a.current !== undefined ? { planId: a.id, step: a.current } : undefined;
    const cmd: SentCommand = { line, source, ts: Date.now(), plan: step };
    this.commands.push(cmd);
    if (this.commands.length > 200) this.commands.splice(0, this.commands.length - 200);
    if (/^play\b/i.test(line)) this.lastPlay = cmd;
    this.refreshPending = true;
    this.scheduleRefresh(this.opts.settleMs);
  }

  private onText(line: string): void {
    if (PROBE_DEAD_RE.test(line)) {
      this.markProbeDead(line.trim());
      return;
    }
    // `$#` repeats the last probe result too (4 decimals, SimpleShell.cpp:1478), so only the PRB line
    // that answers a probe move (3 decimals, ZProbe.cpp:599) counts.
    const prb = PROBE_REPLY.test(line.trim()) ? parseProbeLine(line) : undefined;
    if (prb && this.probeMoveSent) {
      this.probeMoveSent = false;
      if (prb.success) {
        this.markProbeAlive("Probe made contact");
        if (this.probeFace !== undefined) this.addSurface(prb, this.probeFace);
      }
      this.probeFace = undefined;
    }
  }

  private onStatus(s: MachineStatus): void {
    const now = Date.now();
    const inJob = s.progress !== undefined && (s.state === "Run" || s.state === "Pause" || s.state === "Tool" || s.state === "Hold");
    if (inJob) this.jobActive = true;
    else if (this.jobActive) {
      this.jobActive = false;
      this.jobEndedAt = now;
      this.refreshPending = true; // job end: offsets may have changed inside the file
    }
    // Two reports in a row at rest, a while after the send: whatever was sent has finished.
    this.idleSince = s.state === "Idle" && s.progress === undefined ? (this.idleSince ?? now) : undefined;
    if (this.idleSince !== undefined && now - this.idleSince >= COMMAND_SETTLED_MS) for (const c of this.commands) if (now - c.ts >= COMMAND_SETTLED_MS) c.doneAt ??= now;
    if (s.state === "Alarm") this.forgetSurfaces(`alarm${s.haltReason !== undefined ? ` ${s.haltReason}` : ""}`);
    if (s.tool) {
      this.setTool(s.tool.number);
      if (this.toolState.tlo === undefined || Math.abs(this.toolState.tlo - s.tool.tlo) > TOL) {
        this.tloChanged(this.toolState.tlo, s.tool.tlo);
        this.toolState.tlo = s.tool.tlo;
      }
      // While a re-read is due (a relevant command was just sent), let it pick up TLO together with
      // the WCS / REFMZ values so one command gives one change record.
      if (!this.refreshPending && !this.refreshing) this.ingest({ TLO: s.tool.tlo }, now);
    }
    if (this.toolMzPending && s.state === "Idle" && this.toolState.tool !== undefined && this.toolState.tool >= 0) {
      this.toolMzPending = false;
      this.toolMzTool = this.toolState.tool;
    }
    if (s.config && s.config.func !== this.rotaryState.funcSetting) {
      this.rotaryState = { ...this.rotaryState, funcSetting: s.config.func, capable: decodeFuncSetting(s.config.func)?.aHome };
      this.emitRotary();
    }
    if (s.state === "Alarm" && s.haltReason === 12 && this.lastAlarm !== 12) this.markProbeDead("Alarm 12: probe dead or not set");
    if (s.state === "Tool") {
      this.measuredAt = now;
      this.unmeasured = undefined;
      this.topics.resolve(UNMEASURED);
    }
    if (this.unmeasured && now - this.unmeasured.at > this.opts.unmeasuredGraceMs) {
      const u = this.unmeasured;
      this.unmeasured = undefined;
      if (this.toolState.tool === u.tool) {
        this.deps.store.log("machine", "tool.unmeasured", { tool: u.tool, prev: u.prev });
        this.notice(
          "warning",
          `T${u.tool} hasn't been measured`,
          `The tool number changed from T${u.prev} to T${u.tool} without a tool change or measurement (M493.2 only relabels), so the machine still uses T${u.prev}'s length. Measure it (Measure in the Tool cell, or M491) before cutting.`,
          UNMEASURED,
        );
      }
    }
    if (this.probeMeasure) {
      if (s.state === "Alarm") this.probeMeasure = undefined;
      else if (s.state !== "Idle") this.probeMeasure.seenBusy = true;
      else if (this.probeMeasure.seenBusy) {
        this.probeMeasure = undefined;
        this.markProbeAlive("Probe touched the tool setter");
      }
    }
    this.lastAlarm = s.state === "Alarm" ? s.haltReason : undefined;
    if (this.refreshPending && !this.refreshing && !this.settleTimer && this.canRead()) this.scheduleRefresh(this.opts.settleMs);
  }

  private setTool(t: number): void {
    if (t === this.toolState.tool) return;
    const known = this.toolState.tool !== undefined;
    const prev = this.toolState.tool;
    // A cutter's number changed with no tool change or measure in the last 2 minutes: the machine
    // still uses the old tool's length (M493.2 only relabels). Checked again a little later, so a
    // relabel that a tool change follows at once (a forced-change trick in a file) says nothing.
    if (prev !== undefined && prev >= 0 && t >= 0 && probeKindOf(t) === undefined && Date.now() - this.measuredAt > 120_000) {
      this.unmeasured = { tool: t, prev, at: Date.now() };
    }
    this.toolState.tool = t;
    // a new tool moves past the old one's warnings: unmeasured, and a probe that failed its check
    this.topics.resolve(UNMEASURED);
    this.topics.resolve(PROBE_DEAD);
    this.forgetSurfaces(`tool T${prev ?? "?"} → T${t}`);
    const which = probeKindOf(t);
    this.probeState = {
      registered: which !== undefined,
      which,
      // A different tool means a different (or re-seated) probe: the last signal check no longer applies.
      alive: known ? undefined : this.probeState.alive,
      checkedAt: known ? undefined : this.probeState.checkedAt,
      message: undefined,
    };
    this.emitTool();
  }

  /** A real probe touch proves the probe works, whatever the last M492.3 said. Only for a registered probe. */
  private markProbeAlive(text: string): void {
    if (!this.probeState.registered || this.probeState.alive === true) return;
    const was = this.probeState.alive;
    this.probeState = { ...this.probeState, alive: true, checkedAt: Date.now(), message: text };
    this.deps.store.log("machine", "probe.check", { alive: true, text, was });
    this.emitTool();
    this.topics.resolve(PROBE_DEAD);
  }

  private notice(level: NoticeLevel, title: string, body: string | undefined, topic?: string): void {
    if (topic) this.topics.opened(topic);
    this.emit("notify", level, title, body, topic);
  }

  private markProbeDead(text: string): void {
    this.probeMeasure = undefined;
    this.probeState = { ...this.probeState, alive: false, checkedAt: Date.now(), message: PROBE_FAIL_TEXT };
    this.deps.store.log("machine", "probe.check", { alive: false, text });
    this.emitTool();
    this.notice("warning", "Probe signal check failed", `${text}. Reseat, retry, or test the probe input in diagnostics.`, PROBE_DEAD);
  }

  /** `config-get sd <key>` for each rotary key (pure reads, allowed read-only). */
  private async readRotaryConfig(): Promise<void> {
    this.rotaryReading = true;
    const config: RotaryConfig = {};
    const problems: string[] = [];
    for (const key of ROTARY_CONFIG_KEYS) {
      if (!this.canRead()) {
        // a job started (or the link dropped): try again at a later refresh
        this.rotaryReading = false;
        return;
      }
      try {
        const r = parseConfigGet(await this.deps.driver.command(`config-get sd ${key}`, "server"));
        const n = configNumber(r?.value);
        if (r && r.key === key && n !== undefined) config[key] = n;
        else problems.push(r ? (r.value === undefined ? `${key} is not in config` : `${key} = "${r.value}" is not a number`) : `no reply for ${key}`);
      } catch (e) {
        problems.push(`${key}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    this.rotaryRead = true;
    this.rotaryReading = false;
    this.rotaryState = { ...this.rotaryState, config, ...rotaryGeometry(config), readAt: Date.now(), error: problems.length > 0 ? problems.join("; ") : undefined };
    this.emitRotary();
  }

  private emitRotary(): void {
    this.emit("rotary", this.rotary);
  }

  private emitTool(): void {
    this.emit("toolState", this.tool, this.probe);
  }

  // ---------------------------------------------------------------- change detection

  private ingest(vals: Record<string, number | undefined>, at: number): void {
    const diffs: OffsetDiff[] = [];
    let since = Infinity;
    for (const [k, v] of Object.entries(vals)) {
      if (v === undefined || !Number.isFinite(v)) continue;
      const old = this.values.get(k);
      if (!old) {
        this.values.set(k, { v, at });
        continue;
      }
      if (Math.abs(old.v - v) > TOL) {
        diffs.push({ target: k, before: old.v, after: v });
        since = Math.min(since, old.at);
        this.values.set(k, { v, at });
      } else old.at = at;
    }
    if (diffs.length > 0) this.record(diffs, since, at);
  }

  private causeFor(since: number, at: number): OffsetChange["cause"] {
    const from = since - this.opts.causeSlackMs;
    // Sent since the old value was seen, or still running then: M495 levels for minutes and moves
    // the zero at its end, M6 waits for the tool and measures it after.
    const cmd = [...this.commands].reverse().find((c) => c.ts <= at && (c.ts >= from || c.doneAt === undefined || c.doneAt >= from));
    if (cmd) return cmd.plan ? { kind: "plan", planId: cmd.plan.planId, step: cmd.plan.step } : { kind: "command", line: cmd.line, source: cmd.source };
    // A job ran (or ended) since the old value was seen: the file's own G10/M6 lines.
    if (this.lastPlay && (this.jobActive || (this.jobEndedAt !== undefined && this.jobEndedAt >= from))) {
      return { kind: "command", line: this.lastPlay.line, source: this.lastPlay.source };
    }
    return { kind: "unexplained" };
  }

  private record(diffs: OffsetDiff[], since: number, at: number): void {
    for (const d of diffs) {
      if (d.target === "TOOLMZ") {
        this.toolMzPending = true;
        this.toolMzTool = undefined;
      }
      if (d.target === "REFMZ") this.toolState.refMzTool = this.toolMzPending ? this.toolState.tool : this.toolMzTool;
    }
    const cause = this.causeFor(since, at);
    const change: OffsetChange = {
      id: randomUUID(),
      ts: at,
      diffs,
      cause,
      undoable: diffs.some((d) => isUndoableTarget(d.target) && d.before !== undefined),
    };
    this.insert.run(change.id, change.ts, cause.kind === "unexplained" ? 1 : 0, JSON.stringify(change));
    this.deps.store.log("server", "offset.change", change);
    this.emit("offsetChange", change);
    if (cause.kind === "unexplained") {
      this.notice("warning", "Unexplained offset change", `${diffs.map(diffText).join("; ")}. Nothing this controller sent explains it (Studio, the pendant, or the firmware?).`);
    }
  }

  /** Persisted changes, newest first. `targets`: only changes touching one of these (e.g. "G54.Z", "TLO"). */
  changes(f: { limit?: number; targets?: string[]; sinceMs?: number } = {}): OffsetChange[] {
    const limit = Math.min(500, Math.max(1, f.limit ?? 50));
    const rows = this.deps.store.db
      .prepare(`SELECT json FROM offset_changes ${f.sinceMs !== undefined ? "WHERE ts >= ?" : ""} ORDER BY ts DESC, rowid DESC LIMIT ?`)
      .all(...(f.sinceMs !== undefined ? [f.sinceMs] : []), f.targets ? 1000 : limit) as { json: string }[];
    let out = rows.map((r) => JSON.parse(r.json) as OffsetChange);
    if (f.targets) {
      const t = new Set(f.targets);
      out = out.filter((c) => c.diffs.some((d) => t.has(d.target)));
    }
    return out.slice(0, limit);
  }

  getChange(id: string): OffsetChange | undefined {
    const r = this.deps.store.db.prepare("SELECT json FROM offset_changes WHERE id = ?").get(id) as { json: string } | undefined;
    return r ? (JSON.parse(r.json) as OffsetChange) : undefined;
  }

  // ---------------------------------------------------------------- explain

  /** work = machine − WCS (+ G92) − TLO (Z only), with the last changes to each term (Robot.cpp:487). */
  async explainReadout(axis: Axis): Promise<ReadoutExplanation> {
    if ((this.tablesAt === undefined || Date.now() - this.tablesAt > 2000) && this.canRead()) await this.refresh().catch(() => undefined);
    const st = this.deps.driver.lastStatus;
    if (!st) throw new Error("No machine status yet");
    const machine = st.mpos[axis];
    if (machine === undefined) throw new Error(`The machine does not report ${axis.toUpperCase()}`);
    const name = this.active;
    const off = name !== undefined ? this.wcsTable[name] : undefined;
    if (name === undefined || !off) {
      // Tables not read (e.g. a job is paused, so we don't query): derive the offset from the status report.
      const reportedWork = st.wpos[axis];
      if (reportedWork === undefined) throw new Error("Offsets not read yet and the machine doesn't report work position");
      const tloZ = axis === "z" ? (this.toolState.tlo ?? 0) : 0;
      const derived = machine - reportedWork - tloZ;
      const A0 = axis.toUpperCase();
      const label = name ?? "active WCS";
      return {
        axis, work: reportedWork, machine, wcs: { name: label, value: derived }, tlo: tloZ,
        equation: `work ${A0} ${f3(reportedWork)} = machine ${f3(machine)} − ${label} ${f3(derived)}${axis === "z" ? ` − TLO ${f3(tloZ)}` : ""} (offset derived from the status report; tables are re-read when the machine is idle)`,
        lastChanges: this.changes({ targets: axis === "z" ? ["TLO", "REFMZ", "TOOLMZ"] : [], limit: 5 }),
      };
    }
    const wcs = off[axis];
    const tlo = axis === "z" ? (this.toolState.tlo ?? 0) : 0;
    const g92 = axis === "a" ? 0 : (this.g92?.[axis] ?? 0);
    const computed = machine - wcs + g92 - tlo;
    const reported = st.wpos[axis];
    const work = reported ?? computed;
    const A = axis.toUpperCase();
    let equation = `work ${A} ${f3(computed)} = machine ${f3(machine)} − ${name} ${f3(wcs)}`;
    if (axis === "z") equation += ` − TLO ${f3(tlo)}`;
    if (Math.abs(g92) > TOL) equation += ` + G92 ${f3(g92)}`;
    if (reported !== undefined && Math.abs(reported - computed) > 0.005) equation += ` (the machine reports ${f3(reported)}; the tables may have changed since the last read)`;
    const targets = [`${name}.${A}`, ...(axis === "z" ? ["TLO", "REFMZ", "TOOLMZ"] : []), ...(axis === "a" ? [] : [`G92.${A}`])];
    return { axis, work, machine, wcs: { name, value: wcs }, tlo, equation, lastChanges: this.changes({ targets, limit: 5 }) };
  }

  // ---------------------------------------------------------------- probe actions

  /**
   * Send `M492.3` and record the result. Refused read-only (the driver's allowlist: it halts the
   * machine on failure). Only meaningful with a probe tool, within 10 s of a probe trigger.
   */
  async probeCheck(source: CommandSource = "ui"): Promise<ProbeState> {
    const t = this.toolState.tool;
    if (t === undefined) throw new Error("Active tool unknown; wait for a status report");
    if (probeKindOf(t) === undefined) throw new Error(`The active tool is T${t}, not a probe (T9999 3D / T0 wired): register the probe first`);
    const r = parseProbeCheck(await this.deps.driver.command("M492.3", source));
    if (r.alive === false) {
      this.markProbeDead(r.message ?? "Probe dead or not set");
    } else {
      this.probeState = {
        ...this.probeState,
        alive: r.alive,
        checkedAt: Date.now(),
        message: r.alive === true ? "Probe signal OK (M492.3)" : `No verdict from M492.3${r.message !== undefined ? `: ${r.message}` : ""}`,
      };
      this.deps.store.log(source, "probe.check", { alive: r.alive, message: r.message });
      this.emitTool();
    }
    return this.probe;
  }

  /**
   * Register the probe as the active tool. `M493.2 Tn` only relabels (ATCHandler.cpp:2210-2240): TLO
   * and TOOLMZ stay the previous tool's. So the plan also measures it (`M491`, which for a probe tool
   * ends with the firmware's own M492.3 signal check) and re-reads the tables. Goes through the
   * classifier and needs approval like any plan.
   */
  async probeRegister(kind: "3d" | "wired"): Promise<Plan> {
    const t = kind === "3d" ? 9999 : 0;
    const name = kind === "3d" ? "3D probe" : "wired probe";
    const prev = this.toolState.tool;
    const steps: StepInput[] = [
      {
        description: `Register the ${name} as the active tool (M493.2 T${t}). This only relabels the tool; it does not measure it.`,
        gcode: [`M493.2 T${t}`],
        risk: "medium",
      },
      {
        description: `Measure the ${name} on the tool setter (M491), so TLO and TOOLMZ are the probe's${prev !== undefined && prev !== t ? `, not T${prev}'s` : ""}. The firmware checks the probe signal (M492.3) at the end.`,
        gcode: ["M491"],
        risk: "high",
        expect: "Probe touches the tool setter; no 'Probe dead or not set' error",
      },
      { description: "Verify: re-read the tool table and offsets", gcode: ["M498", "$#"], risk: "low" },
    ];
    return this.deps.plans.submit(
      { title: `Register ${name} (T${t})`, summary: `Relabel the active tool as T${t}, measure it on the setter, and re-read the tool table, so probing uses the probe's length.`, steps },
      "ui",
    );
  }

  // ---------------------------------------------------------------- undo

  /**
   * Build and submit a plan that restores the WCS values of a change with `G10 L20 P0`, computed so
   * the stored offset returns to its before-value (work = machine − offset + G92 at the current
   * position; a Z write also clears TLO on the Z1, so TLO is taken as 0). TLO/REFMZ/TOOLMZ cannot be
   * restored with G10.
   */
  async offsetUndo(changeId: string): Promise<Plan> {
    const ch = this.getChange(changeId);
    if (!ch) throw new Error(`No offset change ${changeId}`);
    if (!ch.undoable) throw new Error(`This change cannot be undone with G10: ${ch.diffs.map((d) => d.target).join(", ")} ${undoBlurb}`);
    const byWcs = new Map<string, { axis: "X" | "Y" | "Z" | "A"; before: number; after: number | undefined }[]>();
    for (const d of ch.diffs) {
      const m = WCS_TARGET.exec(d.target);
      if (!m || d.before === undefined) continue;
      const list = byWcs.get(m[1]!) ?? [];
      list.push({ axis: m[2] as "X", before: d.before, after: d.after });
      byWcs.set(m[1]!, list);
    }
    if (byWcs.size !== 1) throw new Error("Undo restores one WCS at a time; this change touched several");
    const [wcs, axes] = [...byWcs.entries()][0]!;
    if (!UNDO_WCS.has(wcs)) throw new Error(`Undo supports G54-G59; ${wcs} is not supported`);
    const st = this.deps.driver.lastStatus;
    if (!st) throw new Error("No machine status: cannot compute the undo at the current position");
    if (this.active === undefined) await this.refresh();
    const active = this.active;
    if (active === undefined) throw new Error("Active WCS unknown; cannot build the undo");
    const g92 = this.g92;
    const words: string[] = [];
    for (const a of axes) {
      if (a.axis === "A") continue; // rotation is not modelled; restore A by hand
      const ax = a.axis.toLowerCase() as "x" | "y" | "z";
      const value = st.mpos[ax] + (g92?.[ax] ?? 0) - a.before;
      words.push(`${a.axis}${fv(value)}`);
    }
    if (words.length === 0) throw new Error("Only an A offset changed; restore it by hand");
    const hasZ = axes.some((a) => a.axis === "Z");
    const what = axes.map((a) => `${wcs}.${a.axis} ${a.after !== undefined ? fv(a.after) : "?"} → ${fv(a.before)}`).join(", ");
    const pos = `machine X${fv(st.mpos.x)} Y${fv(st.mpos.y)} Z${fv(st.mpos.z)}`;
    const steps: StepInput[] = [];
    if (active !== wcs) steps.push({ description: `Select ${wcs} (the WCS being restored; G10 L20 P0 only writes the active WCS)`, gcode: [wcs], risk: "low" });
    steps.push({
      description: `Restore ${what}. Computed for the current position (${pos}); if the machine moves before this runs, create the undo again.${hasZ ? " On the Z1 any Z offset write also clears TLO and re-bases REFMZ to the current tool." : ""}`,
      gcode: [`G10 L20 P0 ${words.join(" ")}`],
      risk: "medium",
    });
    steps.push({ description: `Verify: re-read the offsets; ${wcs} should be back to ${axes.map((a) => `${a.axis} ${fv(a.before)}`).join(" ")}`, gcode: ["$#"], capture: { kind: "wcs", name: `${wcs}_restored`, wcs }, risk: "low" });
    if (active !== wcs) steps.push({ description: `Re-select ${active} (active before the undo)`, gcode: [active], risk: "low" });
    const plan = await this.deps.plans.submit({ title: `Undo offset change: ${what}`, summary: `Restores ${wcs} to its value before the change at ${new Date(ch.ts).toISOString()} with G10 L20 P0, then re-reads $#.`, steps }, "ui");
    this.deps.store.log("ui", "offset.undo", { changeId, planId: plan.id, status: plan.status });
    return plan;
  }
}

const undoBlurb = "(TLO, TOOLMZ and REFMZ are set by measuring the tool: M491 or a tool change; G92 with G92.1)";

/**
 * The face a G38.2/.3 (toward contact) touches, from its single axis word: on the Z1 the word is a
 * signed distance, so its sign is the direction (relative even under G90, like the interpreter's
 * G38 model in gcode/src/interpreter.ts). Z- touches a top ("+z"); X+ touches a face whose
 * outward normal is -X. Undefined for probes away (.4/.5), several axes, or no axis.
 */
export function probeFace(line: string): KnownSurface["normal"] | undefined {
  const u = line.toUpperCase().replace(/\(.*?\)|;.*$/g, "");
  if (!/G\s*0*38\.[23](?![\d])/.test(u)) return undefined;
  const moved: { axis: "x" | "y" | "z"; v: number }[] = [];
  for (const axis of ["x", "y", "z"] as const) {
    const m = new RegExp(`${axis.toUpperCase()}\\s*([-+]?\\d*\\.?\\d+)`).exec(u);
    const v = m ? Number(m[1]) : 0;
    if (Number.isFinite(v) && v !== 0) moved.push({ axis, v });
  }
  if (moved.length !== 1) return undefined;
  const { axis, v } = moved[0]!;
  return `${v < 0 ? "+" : "-"}${axis}` as KnownSurface["normal"];
}

function isUndoableTarget(t: string): boolean {
  const m = WCS_TARGET.exec(t);
  return m !== null && UNDO_WCS.has(m[1]!) && m[2] !== "A";
}

function diffText(d: OffsetDiff): string {
  return `${d.target} ${d.before !== undefined ? fv(d.before) : "?"} → ${d.after !== undefined ? fv(d.after) : "?"}`;
}
