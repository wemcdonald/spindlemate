/**
 * Session timeline (M4 left column) from the store's journal.
 *
 * - Consecutive jogs are one row ("12 jog moves"); reads ($#, $G, M498, ?, ls, version…) are
 *   minor rows; more than 3 min with no commands (and no job running) is a gap row.
 * - Commands sent while a plan step runs belong to the plan: a plan is one row (a probe row when it
 *   probes), with the offsets it changed.
 * - Offset writes typed by hand (G10 L20 / L2 from the UI, not from a plan) are their own row,
 *   flagged when they write a number (not just a zero at the contact).
 * - File plays (with their tool-change prompts and length), typed probes, tool changes, homing.
 *
 * Entries carry the data the session drafter needs in `data`; `toSessionItems` strips it for the
 * wire.
 */
import { isReadOnlyCommand, type OffsetChange, type OffsetDiff, type SessionItem, type StepInput } from "@spindlemate/protocol";
import type { EventRow } from "../store.js";
import { durationText } from "./scan.js";
import { basename, codeOf, storedWcs } from "./gcodeText.js";
import { clock } from "./draftModel.js";

export const GAP_MS = 3 * 60_000;
export const LONG_IDLE_MS = 2 * 3600_000;
const PROBE_GROUP_MS = 60_000;

export interface LibraryInfo {
  id: string;
  md5: string;
  name: string;
  estimatedSec: number | undefined;
  tools: number[];
  /** WCS slots the file uses (interpreter stats; G54 is always listed). */
  wcs: string[];
}

/** Resolves a played SD path to the library file it most likely was. */
export type LibraryLookup = (name: string, at: number) => LibraryInfo | undefined;

export type EntryData =
  | { kind: "home" }
  | { kind: "jog"; count: number }
  | { kind: "read"; lines: string[] }
  | {
      kind: "file";
      path: string;
      name: string;
      libraryId: string | undefined;
      md5: string | undefined;
      estimatedSec: number | undefined;
      tools: number[];
      wcs: string[];
      endedAt: number | undefined;
      failed: boolean;
      toolChanges: { at: number; tool: number | undefined }[];
      /** The same file was played earlier in the timeline. */
      again: boolean;
      /** An offset changed since the previous play of this file. */
      afterOffset: OffsetDiff | undefined;
    }
  | { kind: "plan"; planId: string; title: string; steps: StepInput[]; probe: boolean; status: string; diffs: OffsetDiff[] }
  | { kind: "probe"; lines: string[]; diffs: OffsetDiff[] }
  | { kind: "offset"; line: string; typed: boolean; diffs: OffsetDiff[]; values: Record<string, number>; slot: string | undefined }
  | { kind: "mdi"; line: string; park: boolean }
  | { kind: "toolchange"; line: string; tool: number | undefined; calibrate: boolean }
  | { kind: "gap"; ms: number }
  | { kind: "other"; line: string };

export interface TimelineEntry extends SessionItem {
  data: EntryData;
}

export function toSessionItems(entries: TimelineEntry[]): SessionItem[] {
  return entries.map(({ data: _d, ...item }) => ({ ...item }));
}

function unescapePath(p: string): string {
  return p.replace(/\x01/g, " ").replace(/\x02/g, "?").replace(/\x03/g, "&").replace(/\x04/g, "!").replace(/\x05/g, "~");
}

/** "-16.80": two decimals, a plain hyphen so it copies into G-code. */
const mm = (n: number) => (n < 0 ? `-${(-n).toFixed(2)}` : n.toFixed(2));

function diffText(diffs: OffsetDiff[]): string {
  // "G54 Z −16.80 → −16.95", grouped by slot.
  const by = new Map<string, string[]>();
  for (const d of diffs) {
    const m = /^(G5[4-9](?:\.\d)?|TLO|REFMZ|TOOLMZ)\.?([XYZ])?$/.exec(d.target);
    const slot = m?.[1] ?? d.target;
    const axis = m?.[2] ?? "";
    const v = d.before !== undefined && d.after !== undefined ? `${mm(d.before)} → ${mm(d.after)}` : d.after !== undefined ? mm(d.after) : "?";
    by.set(slot, [...(by.get(slot) ?? []), `${axis ? `${axis} ` : ""}${v}`]);
  }
  return [...by].map(([slot, parts]) => `${slot} ${parts.join(" ")}`).join(" · ");
}

function afterText(diffs: OffsetDiff[]): string {
  const by = new Map<string, string[]>();
  for (const d of diffs) {
    const m = /^(G5[4-9])\.([XYZ])$/.exec(d.target);
    if (!m || d.after === undefined) continue;
    by.set(m[1]!, [...(by.get(m[1]!) ?? []), `${m[2]} ${mm(d.after)}`]);
  }
  return [...by].map(([slot, parts]) => `${slot} ${parts.join(" ")}`).join(" · ");
}

function axisValues(code: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const m of code.toUpperCase().replace(/\b[GLP]\s*\d+(\.\d+)?/g, " ").matchAll(/\b([XYZA])\s*([-+]?\d*\.?\d+)/g)) out[m[1]!] = Number(m[2]);
  return out;
}

const isG10 = (up: string) => /\bG\s*0*10(?![.\d])/.test(up) && /\bL\s*20?(?![.\d])/.test(up);

/** Build the timeline from journal rows (any order; sorted by time). */
export function sessionTimeline(events: EventRow[], opts: { from?: number | undefined; to?: number | undefined; library?: LibraryLookup | undefined } = {}): TimelineEntry[] {
  const rows = [...events].filter((e) => (opts.from === undefined || e.ts >= opts.from) && (opts.to === undefined || e.ts <= opts.to)).sort((a, b) => a.ts - b.ts || a.id - b.id);
  const out: TimelineEntry[] = [];
  const plans = new Map<string, { title: string; steps: StepInput[]; entry: TimelineEntry | undefined }>();
  const pendingPlays = new Map<string, { at: number; libraryId: string | undefined; md5: string | undefined; name: string }>();
  let planOpen = false;
  let lastActivity: number | undefined;
  /** The file that may still be running (for gaps), and the last file played (for its notifications). */
  let job: TimelineEntry | undefined;
  let lastFile: TimelineEntry | undefined;
  let lastProbeLineAt = 0;

  const jobEnd = (j: TimelineEntry): number | undefined => {
    const d = j.data;
    if (d.kind !== "file") return undefined;
    return d.endedAt ?? (d.estimatedSec !== undefined ? j.at + d.estimatedSec * 1000 : undefined);
  };
  const touch = (t: number) => {
    lastActivity = lastActivity === undefined ? t : Math.max(lastActivity, t);
  };
  const last = () => out[out.length - 1];
  const entry = (at: number, kind: SessionItem["kind"], text: string, data: EntryData, minor = false, flagged = false, detail: string | undefined = undefined): TimelineEntry => ({ id: "", at, kind, text, detail, minor, flagged, data });
  const push = (e: TimelineEntry) => {
    if (lastActivity !== undefined) {
      let since = lastActivity;
      let running = false;
      if (job) {
        const end = jobEnd(job);
        if (end === undefined) {
          // A job with no recorded end or estimate: assume it ran until this row, so later gaps still show.
          running = true;
          job = undefined;
        } else since = Math.max(since, end);
      }
      if (!running && e.at - since > GAP_MS) {
        const ms = e.at - since;
        const mins = Math.round(ms / 60_000);
        out.push(entry(since, "gap", ms >= 3600_000 ? `${Math.floor(mins / 60)} h ${mins % 60} min, no commands` : `${mins} min, no commands`, { kind: "gap", ms }));
      }
    }
    out.push(e);
    touch(e.at);
  };

  const fileKey = (d: Extract<EntryData, { kind: "file" }>) => d.md5 ?? d.name;

  for (const ev of rows) {
    const p = (ev.payload ?? {}) as Record<string, unknown>;
    switch (ev.type) {
      case "command": {
        const line = typeof p["line"] === "string" ? (p["line"] as string).trim() : "";
        if (!line) break;
        if (planOpen || /^M400$/i.test(line)) {
          touch(ev.ts);
          break;
        }
        if (/^<jog(Stop|Keepalive)>$|^<jog stop/i.test(line) || /^upload\s/.test(line) || /^<status>$/.test(line)) {
          touch(ev.ts);
          break;
        }
        const up = codeOf(line).toUpperCase() || line.toUpperCase();
        const l = last();
        if (/^\$J\b|^<jog\s/i.test(line)) {
          if (l?.data.kind === "jog" && ev.ts - lastActivityOr(l) <= GAP_MS) {
            l.data.count++;
            l.text = `${l.data.count} jog moves`;
            touch(ev.ts);
          } else push(entry(ev.ts, "jog", "1 jog move", { kind: "jog", count: 1 }, true));
          break;
        }
        if (line === "?" || isReadOnlyCommand(line)) {
          if (l?.data.kind === "read" && ev.ts - lastActivityOr(l) <= GAP_MS) {
            l.data.lines.push(line);
            const uniq = [...new Set(l.data.lines)];
            l.text = `${l.data.lines.length} reads: ${uniq.join(", ")}`;
            touch(ev.ts);
          } else push(entry(ev.ts, "read", `MDI ${line}`, { kind: "read", lines: [line] }, true, false, "read only"));
          break;
        }
        const play = /^play\s+(.+)$/i.exec(line);
        if (play) {
          const path = unescapePath(play[1]!.trim());
          const name = basename(path);
          const pend = pendingPlays.get(path);
          const fresh = pend && ev.ts - pend.at < 120_000 ? pend : undefined;
          const found = opts.library?.(name, ev.ts);
          const lib = found && (fresh?.md5 === undefined || found.md5 === fresh.md5) ? found : undefined;
          const info = { libraryId: fresh?.libraryId ?? lib?.id, md5: fresh?.md5 ?? lib?.md5 };
          const libInfo = lib;
          const d: Extract<EntryData, { kind: "file" }> = {
            kind: "file",
            path,
            name,
            libraryId: info.libraryId,
            md5: info.md5,
            estimatedSec: libInfo?.estimatedSec,
            tools: libInfo?.tools ?? [],
            wcs: libInfo?.wcs ?? [],
            endedAt: undefined,
            failed: false,
            toolChanges: [],
            again: false,
            afterOffset: undefined,
          };
          const prev = [...out].reverse().find((x) => x.data.kind === "file" && fileKey(x.data) === fileKey(d));
          if (prev) {
            d.again = true;
            // "At the lowered Z": an offset changed between the two plays, with no other file in between.
            const since = out.slice(out.indexOf(prev) + 1);
            if (!since.some((x) => x.data.kind === "file")) d.afterOffset = [...since].reverse().flatMap((x) => (x.data.kind === "offset" || x.data.kind === "plan" || x.data.kind === "probe" ? x.data.diffs : []))[0];
          }
          const e = entry(ev.ts, "file", `Played ${name}${d.again ? " again" : ""}`, d);
          push(e);
          job = e;
          lastFile = e;
          pendingPlays.delete(path);
          break;
        }
        if (/^\$H$/i.test(line) || /\bG\s*28\.2\b/.test(up)) {
          push(entry(ev.ts, "home", "Homed", { kind: "home" }));
          break;
        }
        // Continue at a manual tool change (M490.2, the controller's button): part of that change
        // (a file's M6 or a typed one), not a step of its own.
        if (/^M\s*0*490\.[12]$/.test(up)) break;
        if (/^(suspend|resume)$/i.test(line)) {
          push(entry(ev.ts, "other", line === "suspend" ? "Paused the job" : "Resumed the job", { kind: "other", line }, true));
          break;
        }
        if (/^abort$/i.test(line)) {
          push(entry(ev.ts, "other", "Aborted the job", { kind: "other", line }));
          break;
        }
        if (/\bG\s*38\.[2-5]\b/.test(up)) {
          if (l?.data.kind === "probe" && ev.ts - lastProbeLineAt < PROBE_GROUP_MS) {
            l.data.lines.push(line);
            touch(ev.ts);
          } else push(entry(ev.ts, "probe", `Typed probe ${line}`, { kind: "probe", lines: [line], diffs: [] }));
          lastProbeLineAt = ev.ts;
          break;
        }
        if (isG10(up)) {
          const values = axisValues(up);
          const n = Number(/\bP\s*(\d+)/.exec(up)?.[1] ?? 0);
          const slot = storedWcs(line)[0];
          const zeroish = Object.values(values).every((v) => Math.abs(v) <= 3);
          if (l?.data.kind === "probe" && ev.ts - lastProbeLineAt < PROBE_GROUP_MS && zeroish && /\bL\s*20\b/.test(up)) {
            l.data.lines.push(line);
            lastProbeLineAt = ev.ts;
            touch(ev.ts);
            break;
          }
          const typed = ev.source === "ui";
          const number = Object.values(values).some((v) => v !== 0);
          const e = entry(ev.ts, "offset", `MDI ${line}`, { kind: "offset", line, typed, diffs: [], values, slot: n === 0 ? undefined : slot }, false, typed && number, number ? "set by hand" : "zero set here by hand");
          push(e);
          break;
        }
        if (l?.data.kind === "probe" && ev.ts - lastProbeLineAt < PROBE_GROUP_MS && /^G9[01]\b|^G91\s+G0|^G0\s+[XYZ][-\d.]+\s*$/i.test(up)) {
          l.data.lines.push(line);
          lastProbeLineAt = ev.ts;
          touch(ev.ts);
          break;
        }
        if (/\bM\s*0*6(?![.\d])/.test(up)) {
          const tool = Number(/\bT\s*(\d+)/.exec(up)?.[1] ?? NaN);
          push(entry(ev.ts, "toolchange", Number.isFinite(tool) ? `Tool change to T${tool}` : "Tool change", { kind: "toolchange", line, tool: Number.isFinite(tool) ? tool : undefined, calibrate: false }, false, false, `MDI ${line}`));
          break;
        }
        if (/\bM\s*491(?![.\d])/.test(up)) {
          push(entry(ev.ts, "toolchange", "Measured the tool length by hand (M491)", { kind: "toolchange", line, tool: undefined, calibrate: true }, false, false, `MDI ${line}`));
          break;
        }
        if (/\bM\s*493\.2\b/.test(up)) {
          const tool = Number(/\bT\s*(\d+)/.exec(up)?.[1] ?? NaN);
          push(entry(ev.ts, "toolchange", `Relabelled the tool${Number.isFinite(tool) ? ` as T${tool}` : ""} (M493.2)`, { kind: "toolchange", line, tool: Number.isFinite(tool) ? tool : undefined, calibrate: false }, false, false, `MDI ${line}`));
          break;
        }
        const v = axisValues(up);
        const park = /\bG\s*0*53\b/.test(up) && v["Z"] !== undefined && v["Z"] >= -5 && v["X"] === undefined && v["Y"] === undefined;
        push(entry(ev.ts, "mdi", `MDI ${line}`, { kind: "mdi", line, park }, false, false, park ? "park" : undefined));
        break;
      }
      case "plan.submitted": {
        const id = String(p["id"] ?? "");
        const steps = Array.isArray(p["steps"]) ? (p["steps"] as { d?: unknown; g?: unknown }[]).map((s) => ({ description: String(s.d ?? ""), gcode: Array.isArray(s.g) ? (s.g as unknown[]).map(String) : [] })) : [];
        plans.set(id, { title: String(p["title"] ?? "Plan"), steps, entry: undefined });
        break;
      }
      case "plan.step.start": {
        planOpen = true;
        const id = String(p["id"] ?? "");
        const pl = plans.get(id) ?? { title: "Plan", steps: [], entry: undefined };
        plans.set(id, pl);
        if (!pl.entry) {
          const probe = pl.steps.some((s) => s.gcode.some((g) => /\bG\s*38\.[2-5]\b/i.test(g)));
          const e = entry(ev.ts, probe ? "probe" : "other", pl.title, { kind: "plan", planId: id, title: pl.title, steps: pl.steps, probe, status: "running", diffs: [] });
          pl.entry = e;
          push(e);
        } else touch(ev.ts);
        break;
      }
      case "plan.step.done":
      case "plan.paused":
        planOpen = false;
        touch(ev.ts);
        break;
      case "plan.done":
      case "plan.failed":
      case "plan.aborted":
      case "plan.cancelled": {
        planOpen = false;
        const e = plans.get(String(p["id"] ?? ""))?.entry;
        if (e && e.data.kind === "plan") {
          e.data.status = ev.type.slice(5);
          if (e.data.status !== "done") e.detail = [e.detail, e.data.status].filter(Boolean).join(" · ");
        }
        touch(ev.ts);
        break;
      }
      case "offset.change": {
        if (ev.source === "run") break;
        const change = p as unknown as OffsetChange;
        const diffs = Array.isArray(change.diffs) ? change.diffs : [];
        if (!diffs.length) break;
        const cause = change.cause;
        if (cause?.kind === "plan") {
          const e = plans.get(cause.planId)?.entry;
          if (e && e.data.kind === "plan") {
            e.data.diffs.push(...diffs);
            e.detail = diffText(e.data.diffs);
          }
        } else if (cause?.kind === "command") {
          if (/^play\s/i.test(cause.line)) break;
          const e = [...out].reverse().find((x) => ev.ts - x.at < 10 * 60_000 && ((x.data.kind === "offset" && x.data.line === cause.line) || (x.data.kind === "probe" && x.data.lines.includes(cause.line))));
          if (e && (e.data.kind === "offset" || e.data.kind === "probe")) {
            e.data.diffs.push(...diffs);
            if (e.data.kind === "offset") {
              const z = e.data.diffs.find((d) => /\.Z$/.test(d.target) && d.before !== undefined && d.after !== undefined);
              const how = z ? (z.after! < z.before! ? "lowered by hand" : "raised by hand") : "set by hand";
              e.detail = `${diffText(e.data.diffs)} · ${e.flagged ? how : "zero set here by hand"}`;
            } else e.detail = diffText(e.data.diffs);
          }
        } else if (cause?.kind === "unexplained") {
          push(entry(ev.ts, "offset", "Offset changed outside this controller", { kind: "offset", line: "", typed: false, diffs, values: {}, slot: undefined }, false, false, diffText(diffs)));
        }
        break;
      }
      case "notify": {
        const title = String(p["title"] ?? "");
        const f = lastFile;
        if (!f || f.data.kind !== "file" || f.data.endedAt !== undefined) break;
        if (/^Tool change needed/.test(title)) {
          const tool = Number(/(\d+)/.exec(String(p["body"] ?? ""))?.[1] ?? NaN);
          f.data.toolChanges.push({ at: ev.ts, tool: Number.isFinite(tool) ? tool : undefined });
        } else if (/^Job (finished|failed|aborted)/.test(title)) {
          f.data.endedAt = ev.ts;
          f.data.failed = !/finished/.test(title);
          touch(ev.ts);
          job = undefined;
        }
        break;
      }
      case "homed": {
        if (p["homed"] !== true) break;
        const recent = [...out].reverse().find((x) => x.data.kind === "home");
        if (recent && ev.ts - recent.at < 120_000) break;
        push(entry(ev.ts, "home", "Homed", { kind: "home" }));
        break;
      }
      case "alarm":
        push(entry(ev.ts, "other", `Alarm ${String(p["code"] ?? "")}`.trim(), { kind: "other", line: "" }));
        break;
      case "file.play": {
        const path = String(p["path"] ?? "");
        if (path) pendingPlays.set(path, { at: ev.ts, libraryId: typeof p["libraryId"] === "string" ? (p["libraryId"] as string) : undefined, md5: typeof p["md5"] === "string" ? (p["md5"] as string) : undefined, name: basename(path) });
        break;
      }
      default:
        break;
    }
  }

  function lastActivityOr(e: TimelineEntry): number {
    return Math.max(e.at, lastActivity ?? e.at);
  }

  // Details for file rows, ids, and the "piece 2?" mark.
  for (const e of out) {
    const d = e.data;
    if (d.kind !== "file") continue;
    const secs = d.endedAt !== undefined ? (d.endedAt - e.at) / 1000 : d.estimatedSec;
    const parts: string[] = [];
    const dur = durationText(secs);
    if (dur) parts.push(dur);
    if (d.failed) parts.push("stopped early");
    if (d.toolChanges.length) {
      const first = d.tools[0];
      const swaps = d.toolChanges.map((t) => `${t.tool !== undefined ? `T${t.tool}` : "a tool"} at ${clock(t.at)}`).join(", ");
      parts.push(`${first !== undefined ? `T${first}, ` : ""}swapped to ${swaps}`);
    } else if (d.tools.length) parts.push(d.tools.map((t) => `T${t}`).join(", "));
    if (d.again && d.afterOffset) {
      const z = d.afterOffset;
      parts.push(z.before !== undefined && z.after !== undefined && /\.Z$/.test(z.target) ? (z.after < z.before ? "at the lowered Z" : "at the raised Z") : "after the offset change");
    }
    e.detail = parts.join(" · ") || undefined;
  }
  out.forEach((e, i) => (e.id = `s${i}`));
  const span = defaultSpan(out);
  if (span) {
    const next = out.find((e) => e.at > span.to && e.data.kind === "file");
    if (next) next.detail = [next.detail, "piece 2?"].filter(Boolean).join(" · ");
  }
  for (const e of out) if (e.data.kind === "plan" && !e.detail && e.data.diffs.length) e.detail = afterText(e.data.diffs);
  return out;
}

/**
 * The span the copilot proposes (M4): from the start of the latest working session (the first home
 * after the last long idle, else the first event after it) until just before the session's first
 * file is played a second time (piece 2). Undefined for an empty timeline.
 */
export function defaultSpan(entries: TimelineEntry[]): { from: number; to: number } | undefined {
  if (!entries.length) return undefined;
  let startIdx = 0;
  entries.forEach((e, i) => {
    if (e.data.kind === "gap" && e.data.ms >= LONG_IDLE_MS) startIdx = i + 1;
  });
  if (startIdx >= entries.length) startIdx = entries.length - 1;
  const session = entries.slice(startIdx);
  const home = session.find((e) => e.data.kind === "home");
  const start = home ?? session[0]!;
  const after = entries.slice(entries.indexOf(start));
  const firstFile = after.find((e) => e.data.kind === "file");
  const key = (e: TimelineEntry) => (e.data.kind === "file" ? (e.data.md5 ?? e.data.name) : undefined);
  const repeat = firstFile ? after.find((e) => e !== firstFile && e.at >= firstFile.at && key(e) === key(firstFile)) : undefined;
  const lastIn = repeat ? [...after].reverse().find((e) => e.at < repeat.at) : after[after.length - 1];
  const end = lastIn?.data.kind === "file" ? (lastIn.data.endedAt ?? lastIn.at) : (lastIn?.at ?? start.at);
  return { from: start.at, to: repeat ? Math.min(repeat.at - 1, end) : end };
}
