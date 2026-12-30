/**
 * Suggestions engine (M1 `?pop=1`): watches the journal and offers help at the moment it's useful,
 * citing what the person just did.
 *
 * Triggers:
 * - file_repeat: the same library file (md5) played twice within 12 h, outside a Part run.
 * - multi_file_session: two different files played the same day with a probe or an offset write in between.
 * - probe_then_typed_offset: a probe, then within 10 min a G10 L20 with a number typed by hand.
 * - repo_without_process: a Part with no process.yaml is opened (that includes right after import).
 * - manual_tool_calibrate: M491 typed by hand after a tool change.
 * (wcs_changed_since_last_run is not built yet.)
 *
 * Rules: at most one live suggestion per trigger (a newer one replaces it); held back while a Part
 * run is active (they come up when it ends or is set aside); nothing while
 * `features.suggestions` is off or for triggers in `neverSuggest`; dismissed and acted-on ones are
 * remembered in SQLite (by what caused them) so a restart's journal replay doesn't bring them back.
 */
import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import type { FeatureSettings, Suggestion, SuggestionActionKind, SuggestionTrigger } from "@spindlemate/protocol";
import type { EventRow } from "../store.js";
import { basename, codeOf, stem } from "./gcodeText.js";
import { clock } from "./draftModel.js";

const REPEAT_WINDOW_MS = 12 * 3600_000;
const PROBE_OFFSET_MS = 10 * 60_000;
const TOOL_CALIBRATE_MS = 15 * 60_000;

export interface PartInfo {
  name: string;
  hasProcess: boolean;
  gcode: number;
  readme: boolean;
}

export interface SuggestionDeps {
  db: Database.Database;
  features: () => FeatureSettings;
  setFeatures: (f: FeatureSettings) => void;
  /** A Part run is active (its file plays aren't "the same file again"). */
  runActive: () => boolean;
  partInfo: (partId: string) => PartInfo | undefined;
  /** The session span to draft, for events up to `at` (draft_session context). */
  span: (at: number) => { from: number; to: number } | undefined;
  onChange: (list: Suggestion[]) => void;
  log?: (source: string, type: string, payload: unknown) => void;
  now?: () => number;
}

interface Play {
  id: number;
  at: number;
  md5: string | undefined;
  name: string;
  partRun: boolean;
}

interface Live {
  s: Suggestion;
  key: string;
}

const standardActions = (primary: { label: string; kind: SuggestionActionKind }, extra: Suggestion["actions"] = []): Suggestion["actions"] => [
  { id: "primary", label: primary.label, kind: primary.kind, primary: true },
  ...extra,
  { id: "later", label: "Not now", kind: "dismiss", primary: false },
  { id: "never", label: "Don't suggest this", kind: "never", primary: false },
];

const concept: Suggestion["actions"][number] = { id: "concept", label: "What's a Part?", kind: "open_concept", primary: false };

function shortName(name: string, other: string): string {
  // "bracket-op2-flip-face.nc" next to "bracket-op1-face-profile.nc" -> "op2-flip-face"
  const a = stem(name).split(/([-_ ])/);
  const b = stem(other).split(/([-_ ])/);
  let i = 0;
  while (i < a.length - 1 && a[i] === b[i]) i++;
  const s = a.slice(i).join("").replace(/^[-_ ]+/, "");
  return s || stem(name);
}

function list(items: string[]): string {
  return items.length <= 1 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

export class SuggestionEngine {
  private live = new Map<SuggestionTrigger, Live>();
  private dismissed = new Set<string>();
  private plays: Play[] = [];
  private plans = new Map<string, boolean>();
  private planOpen = false;
  private probes: { at: number; what: string }[] = [];
  private offsets: { at: number; what: string }[] = [];
  private toolChange: { at: number; tool: number | undefined } | undefined;
  private quiet = false;

  constructor(private d: SuggestionDeps) {
    d.db.exec("CREATE TABLE IF NOT EXISTS suggestion_dismissals (key TEXT PRIMARY KEY, trigger TEXT NOT NULL, ts INTEGER NOT NULL)");
    for (const r of d.db.prepare("SELECT key FROM suggestion_dismissals").all() as { key: string }[]) this.dismissed.add(r.key);
  }

  /** Live suggestions, newest first ([] while suggestions are turned off, or held back by a run). */
  list(): Suggestion[] {
    const f = this.d.features();
    if (!f.suggestions || this.d.runActive()) return [];
    return [...this.live.values()]
      .filter((l) => !f.neverSuggest.includes(l.s.trigger))
      .map((l) => l.s)
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  /** Feed past journal rows (startup) without announcing each change. */
  replay(rows: EventRow[]): void {
    this.quiet = true;
    try {
      for (const r of rows) this.ingest(r);
    } finally {
      this.quiet = false;
    }
  }

  /** A run started or ended: what is on show changes, though no suggestion did. */
  runChanged(): void {
    if (this.live.size > 0) this.changed();
  }

  private changed(): void {
    if (!this.quiet) this.d.onChange(this.list());
  }

  private offer(trigger: SuggestionTrigger, key: string, at: number, build: () => Omit<Suggestion, "id" | "trigger" | "createdAt">): void {
    const f = this.d.features();
    if (!f.suggestions || f.neverSuggest.includes(trigger) || this.dismissed.has(key)) return;
    if (this.live.get(trigger)?.key === key) return;
    const s: Suggestion = { id: `sg-${randomUUID().slice(0, 8)}`, trigger, createdAt: at, ...build() };
    this.live.set(trigger, { s, key });
    if (!this.quiet) this.d.log?.("server", "suggestion.offered", { id: s.id, trigger, key });
    this.changed();
  }

  /** A Part was opened (or just imported). */
  partOpened(partId: string): void {
    const info = this.d.partInfo(partId);
    if (!info || info.hasProcess || info.gcode === 0) return;
    this.offer("repo_without_process", `repo_without_process:${partId}`, (this.d.now ?? Date.now)(), () => ({
      title: `Draft steps for ${info.name}?`,
      body: `This repo has ${info.gcode} G-code file${info.gcode === 1 ? "" : "s"}${info.readme ? " and a README" : ""}, but no steps yet. I can draft them from ${info.readme ? "the README and the files" : "the files"}: setups, probing, the order to run them. Nothing is saved until you check it.`,
      actions: standardActions({ label: "Draft steps", kind: "draft_part" }, [concept]),
      context: { partId },
    }));
  }

  /** The person pressed an action. Returns its kind (the client does the rest). */
  act(id: string, actionId: string): SuggestionActionKind {
    const l = [...this.live.values()].find((x) => x.s.id === id);
    if (!l) throw new Error("That suggestion is gone.");
    const a = l.s.actions.find((x) => x.id === actionId);
    if (!a) throw new Error(`No action ${actionId} on that suggestion.`);
    this.d.log?.("ui", "suggestion.acted", { id, trigger: l.s.trigger, action: a.kind });
    if (a.kind === "open_concept" || a.kind === "open_journal") return a.kind;
    if (a.kind === "never") {
      const f = this.d.features();
      if (!f.neverSuggest.includes(l.s.trigger)) this.d.setFeatures({ ...f, neverSuggest: [...f.neverSuggest, l.s.trigger] });
    }
    this.remember(l);
    this.live.delete(l.s.trigger);
    this.changed();
    return a.kind;
  }

  private remember(l: Live): void {
    this.dismissed.add(l.key);
    this.d.db.prepare("INSERT OR IGNORE INTO suggestion_dismissals (key, trigger, ts) VALUES (?, ?, ?)").run(l.key, l.s.trigger, (this.d.now ?? Date.now)());
  }

  ingest(e: EventRow): void {
    const p = (e.payload ?? {}) as Record<string, unknown>;
    switch (e.type) {
      case "plan.submitted": {
        const steps = Array.isArray(p["steps"]) ? (p["steps"] as { g?: unknown }[]) : [];
        this.plans.set(String(p["id"] ?? ""), steps.some((s) => Array.isArray(s.g) && (s.g as unknown[]).some((g) => /\bG\s*38\.[2-5]\b/i.test(String(g)))));
        break;
      }
      case "plan.step.start": {
        this.planOpen = true;
        const id = String(p["id"] ?? "");
        if (this.plans.get(id) && Number(p["step"] ?? 0) === 0) this.probes.push({ at: e.ts, what: `a probe at ${clock(e.ts)}` });
        break;
      }
      case "plan.step.done":
      case "plan.paused":
      case "plan.done":
      case "plan.failed":
      case "plan.aborted":
      case "plan.cancelled":
        this.planOpen = false;
        break;
      case "offset.change": {
        const cause = p["cause"] as { kind?: string } | undefined;
        if (cause?.kind === "plan" || cause?.kind === "command") this.offsets.push({ at: e.ts, what: `an offset change at ${clock(e.ts)}` });
        break;
      }
      case "notify":
        if (/^Tool change needed/.test(String(p["title"] ?? ""))) {
          const tool = Number(/(\d+)/.exec(String(p["body"] ?? ""))?.[1] ?? NaN);
          this.toolChange = { at: e.ts, tool: Number.isFinite(tool) ? tool : undefined };
        }
        break;
      case "file.play":
        this.onPlay(e, p);
        break;
      case "settings_changed":
        if (p["key"] === "features") this.changed();
        break;
      case "command":
        this.onCommand(e, typeof p["line"] === "string" ? (p["line"] as string).trim() : "");
        break;
      default:
        break;
    }
  }

  private onCommand(e: EventRow, line: string): void {
    if (!line || this.planOpen) return;
    const up = codeOf(line).toUpperCase();
    if (/\bG\s*38\.[2-5]\b/.test(up)) {
      this.probes.push({ at: e.ts, what: `a probe at ${clock(e.ts)}` });
      return;
    }
    if (/\bM\s*0*6(?![.\d])/.test(up)) {
      const tool = Number(/\bT\s*(\d+)/.exec(up)?.[1] ?? NaN);
      this.toolChange = { at: e.ts, tool: Number.isFinite(tool) ? tool : undefined };
      return;
    }
    if (e.source !== "ui") return;
    if (/\bG\s*0*10(?![.\d])/.test(up) && /\bL\s*20(?![.\d])/.test(up)) {
      const values = [...up.replace(/\b[GLP]\s*\d+(\.\d+)?/g, " ").matchAll(/\b[XYZA]\s*([-+]?\d*\.?\d+)/g)].map((m) => Number(m[1]));
      this.offsets.push({ at: e.ts, what: `${line} at ${clock(e.ts)}` });
      if (!values.some((v) => v !== 0)) return;
      const probe = [...this.probes].reverse().find((x) => e.ts - x.at <= PROBE_OFFSET_MS && x.at <= e.ts);
      if (!probe) return;
      this.offer("probe_then_typed_offset", `probe_then_typed_offset:${e.id}`, e.ts, () => ({
        title: "Work that offset out from the probe?",
        body: `You probed at ${clock(probe.at)}, then typed ${line} at ${clock(e.ts)}. Next time I can work that change out (from the probe, or from a measurement you type) and show it before applying it.`,
        actions: standardActions({ label: "Make it a step", kind: "draft_session" }, [{ id: "journal", label: "Show in the journal", kind: "open_journal", primary: false }]),
        context: { ...(this.d.span(e.ts) ?? { from: probe.at, to: e.ts }), at: e.ts },
      }));
      return;
    }
    if (/\bM\s*491(?![.\d])/.test(up)) {
      const tc = this.toolChange;
      if (!tc || e.ts - tc.at > TOOL_CALIBRATE_MS) return;
      this.offer("manual_tool_calibrate", `manual_tool_calibrate:${e.id}`, e.ts, () => ({
        title: "Measure tools automatically?",
        body: `You swapped to ${tc.tool !== undefined ? `T${tc.tool}` : "a new tool"} at ${clock(tc.at)} and measured it by hand (M491) at ${clock(e.ts)}. In a Part's steps I can do that after each swap, so you don't have to remember.`,
        actions: standardActions({ label: "Make it part of the steps", kind: "draft_session" }),
        context: this.d.span(e.ts) ?? { from: tc.at, to: e.ts },
      }));
    }
  }

  private onPlay(e: EventRow, p: Record<string, unknown>): void {
    const path = String(p["path"] ?? "");
    const play: Play = { id: e.id, at: e.ts, md5: typeof p["md5"] === "string" ? (p["md5"] as string) : undefined, name: typeof p["name"] === "string" ? (p["name"] as string) : basename(path), partRun: p["partRun"] === true };
    this.plays = this.plays.filter((x) => e.ts - x.at <= REPEAT_WINDOW_MS);
    const earlier = this.plays;
    this.plays = [...earlier, play];
    if (play.partRun || (!this.quiet && this.d.runActive())) return;
    const mine = earlier.filter((x) => !x.partRun);
    // file_repeat: the same file (md5) again within 12 h.
    const first = play.md5 ? mine.find((x) => x.md5 === play.md5) : undefined;
    if (first) {
      const between = [...new Set(mine.filter((x) => x.at > first.at && x.md5 !== play.md5).map((x) => shortName(x.name, play.name)))];
      this.offer("file_repeat", `file_repeat:${play.md5}:${first.id}`, e.ts, () => ({
        title: "Running this file again?",
        body: `You ran ${play.name} at ${clock(first.at)} and ${clock(play.at)}${between.length ? `, and ${list(between)} in between` : ""}. Save them as a Part and I'll keep the files, the setups and the steps between them together, and count pieces.`,
        actions: standardActions({ label: "Make a Part from today", kind: "draft_session" }, [concept]),
        context: this.d.span(e.ts) ?? { from: first.at, to: e.ts - 1 },
      }));
    }
    // multi_file_session: a different file, the same day, with probing or an offset write in between.
    const sameDay = (a: number) => new Date(a).toDateString() === new Date(e.ts).toDateString();
    const other = [...mine].reverse().find((x) => x.md5 !== play.md5 && x.name !== play.name && sameDay(x.at));
    if (other) {
      const work = [...this.probes, ...this.offsets].filter((x) => x.at > other.at && x.at < e.ts).sort((a, b) => a.at - b.at);
      if (work.length) {
        this.offer("multi_file_session", `multi_file_session:${new Date(e.ts).toDateString()}`, e.ts, () => ({
          title: "One process in several files?",
          body: `Today you ran ${other.name} at ${clock(other.at)} and ${play.name} at ${clock(play.at)}, with ${work[0]!.what} in between. That looks like one process in several files. Save it as steps?`,
          actions: standardActions({ label: "Save as steps", kind: "draft_session" }, [concept]),
          context: this.d.span(e.ts + 1) ?? { from: other.at, to: e.ts },
        }));
      }
    }
  }
}
