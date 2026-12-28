/**
 * Repo/folder scanner (M3 "What I found"): walks a Part repo or folder and says what is there.
 *
 * - G-code (.nc .gcode .ngc .tap): the interpreter's stats (tools, WCS, time, bounds), the header
 *   comments (Makera `;@MKR|…`, Fusion-style `(T1 D=6 …)` tool lines, the leading description),
 *   and whether it is a probing-only file (G38.x, no spindle start; usually G10 L20).
 * - Models (.step .stp .stl .obj .3mf .glb .gltf) and docs (README, markdown).
 * - Git LFS pointers are reported as large files that were not fetched; so are G-code files too big
 *   to read (over MAX_GCODE_BYTES).
 * - The README section most likely to be the process ("Making one", "Process", "Steps", "How to",
 *   "Setup N", or the first numbered list), with its real line numbers.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import type { FileStats, ScanSummary, ScannedFile, WcsSlot } from "@spindlemate/protocol";
import { analyzeGcode } from "../analyze.js";
import { basename, codeOf, commentOf, fmt, naturalCompare, selectedWcs, stem, storedWcs } from "./gcodeText.js";

const GCODE_EXT = /\.(nc|gcode|ngc|tap)$/i;
const MODEL_EXT = /\.(step|stp|stl|obj|3mf|glb|gltf)$/i;
const DOC_EXT = /\.(md|markdown|txt)$/i;
const SKIP_DIRS = new Set([".git", "node_modules", ".svn", ".hg"]);
const MAX_FILES = 2000;
const MAX_GCODE_BYTES = 32 * 1024 * 1024;
const LFS_POINTER = /^version https:\/\/git-lfs\.github\.com\/spec\/v1/;

export interface ToolNote {
  number: number;
  diameter: number | undefined;
  type: string | undefined;
  line: number;
  text: string;
}

export interface HeaderLine {
  line: number;
  text: string;
}

export interface GcodeHeader {
  /** First line of the leading descriptive comment (not the file name). */
  description: (HeaderLine & { value: string }) | undefined;
  stock: (HeaderLine & { value: string }) | undefined;
  origin: (HeaderLine & { value: string }) | undefined;
  tools: ToolNote[];
  toolpaths: (HeaderLine & { name: string })[];
}

export interface FileDetail {
  path: string;
  kind: ScannedFile["kind"];
  lfs: boolean;
  size: number;
  header: GcodeHeader | undefined;
  stats: FileStats | undefined;
  /** WCS slots the code selects (G54…G59), first-use order. */
  selects: WcsSlot[];
  /** WCS slots the code stores into with G10 L20. */
  stores: WcsSlot[];
  probes: number;
  /** G-code text (G-code files only; probe files are turned into plans). */
  text: string | undefined;
}

export interface ReadmeSection {
  path: string;
  heading: string | undefined;
  /** "heading": a process-like heading; "list": the first numbered list; "none": no process section found. */
  how: "heading" | "list" | "none";
  lines: { n: number; text: string; used: boolean }[];
}

/** What scanPart returns: the contract's ScanSummary plus what the drafter needs. */
export interface PartScan extends ScanSummary {
  dir: string;
  details: Record<string, FileDetail>;
  section: ReadmeSection | undefined;
}

/** Just the contract's ScanSummary (for the draft's `found`), with the used marks. */
export function summaryOf(scan: PartScan): ScanSummary {
  return {
    files: scan.files.map((f) => ({ ...f, tools: [...f.tools], wcs: [...f.wcs], notes: [...f.notes] })),
    readme: scan.section ? { path: scan.section.path, heading: scan.section.heading, lines: scan.section.lines.map((l) => ({ ...l })) } : undefined,
  };
}

function walk(root: string): string[] {
  const out: string[] = [];
  const visit = (dir: string) => {
    let entries: import("node:fs").Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => naturalCompare(a.name, b.name));
    for (const e of entries) {
      if (out.length >= MAX_FILES) return;
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) visit(join(dir, e.name));
      } else if (e.isFile()) out.push(relative(root, join(dir, e.name)).split(sep).join("/"));
    }
  };
  visit(root);
  return out;
}

function isReadme(path: string): boolean {
  return /^readme(\.[a-z]+)?$/i.test(basename(path));
}

function kindOf(path: string): ScannedFile["kind"] {
  if (GCODE_EXT.test(path)) return "gcode";
  if (MODEL_EXT.test(path)) return "model";
  if (isReadme(path) || DOC_EXT.test(path)) return "doc";
  return "other";
}

// ---------------------------------------------------------------------------
// G-code headers
// ---------------------------------------------------------------------------

const TOOL_TYPES: [RegExp, string][] = [
  [/\bball\b/i, "ball"],
  [/\bbull/i, "bull nose"],
  [/\bchamfer/i, "chamfer"],
  [/\bdrill/i, "drill"],
  [/\bspot/i, "spot drill"],
  [/\bv-?bit|\bengrav/i, "engraver"],
  [/\bface\s*mill/i, "face mill"],
  [/\bflat\b|\bend\s*mill|\bendmill/i, "flat"],
];

function toolType(s: string): string | undefined {
  return TOOL_TYPES.find(([re]) => re.test(s))?.[1];
}

/** `;@MKR|KEY|a|b=c|…` -> key, positional values and k=v fields. */
function mkrFields(text: string): { key: string; values: string[]; fields: Record<string, string> } | undefined {
  const m = /^@MKR\|([^|]+)\|?(.*)$/i.exec(text.trim());
  if (!m) return undefined;
  const values: string[] = [];
  const fields: Record<string, string> = {};
  for (const part of m[2]!.split("|").map((s) => s.trim()).filter(Boolean)) {
    const kv = /^([A-Za-z_]+)\s*[=:]\s*(.+)$/.exec(part);
    if (kv) fields[kv[1]!.toUpperCase()] = kv[2]!.trim();
    else values.push(part);
  }
  return { key: m[1]!.trim().toUpperCase(), values, fields };
}

function nums(s: string): number[] {
  return [...s.matchAll(/[-+]?\d*\.?\d+/g)].map((m) => Number(m[0])).filter(Number.isFinite);
}

function stockText(values: string[], fields: Record<string, string>): string | undefined {
  const d = fields["D"] ?? fields["DIA"] ?? fields["DIAMETER"];
  const l = fields["L"] ?? fields["LEN"] ?? fields["LENGTH"];
  if (d !== undefined && l !== undefined) return `Ø${fmt(Number(d))} × ${fmt(Number(l))}`;
  const named = ["X", "Y", "Z"].map((k) => fields[k]).filter((v): v is string => v !== undefined);
  const dims = named.length === 3 ? named.map(Number) : nums(values.join(" ")).slice(0, 3);
  if (dims.length === 3 && dims.every(Number.isFinite)) return dims.map((n) => fmt(n)).join(" × ");
  return undefined;
}

export function parseHeader(text: string, path: string): GcodeHeader {
  const lines = text.split(/\r?\n/);
  const h: GcodeHeader = { description: undefined, stock: undefined, origin: undefined, tools: [], toolpaths: [] };
  const name = stem(path).toLowerCase();
  let leading = true;
  for (let i = 0; i < Math.min(lines.length, 400); i++) {
    const raw = lines[i]!;
    const n = i + 1;
    const code = codeOf(raw);
    const comment = commentOf(raw);
    if (code && !/^%$/.test(code) && !/^O\d+$/i.test(code)) leading = false;
    if (!comment) continue;
    const mkr = mkrFields(comment);
    if (mkr) {
      const t = raw.trim();
      if (mkr.key === "STOCK") {
        const v = stockText(mkr.values, mkr.fields);
        if (v && !h.stock) h.stock = { line: n, text: t, value: v };
      } else if (mkr.key === "ORIGIN") {
        const v = [...mkr.values, ...Object.entries(mkr.fields).map(([k, x]) => `${k.toLowerCase()} ${x}`)].join(", ").toLowerCase();
        if (v && !h.origin) h.origin = { line: n, text: t, value: v };
      } else if (mkr.key === "TOOL") {
        const all = [...mkr.values, ...Object.entries(mkr.fields).map(([k, v]) => `${k}=${v}`)].join(" ");
        const num = Number(/\bT\s*=?\s*(\d+)/i.exec(all)?.[1] ?? mkr.fields["N"] ?? mkr.fields["NUMBER"] ?? NaN);
        const dia = Number(mkr.fields["D"] ?? mkr.fields["DIA"] ?? mkr.fields["DIAMETER"] ?? /\bD\s*=?\s*([\d.]+)/i.exec(all)?.[1] ?? NaN);
        if (Number.isInteger(num) && !h.tools.some((x) => x.number === num)) h.tools.push({ number: num, diameter: Number.isFinite(dia) ? dia : undefined, type: toolType(all), line: n, text: t });
      } else if (mkr.key === "TOOLPATH" || mkr.key === "OPERATION") {
        const nm = mkr.fields["NAME"] ?? mkr.values.find((v) => !/^T\d+$/i.test(v));
        if (nm) h.toolpaths.push({ line: n, text: t, name: nm });
      }
      continue;
    }
    // Fusion `(T1 D=6. CR=0. - ZMIN=-8. - flat end mill)` / Studio `; T1 D6 CR0 6mm flat`
    const tm = /^T(\d+)\s+D\s*=?\s*([\d.]+)/i.exec(comment);
    if (tm) {
      const num = Number(tm[1]);
      if (!h.tools.some((x) => x.number === num)) h.tools.push({ number: num, diameter: Number(tm[2]), type: toolType(comment), line: n, text: raw.trim() });
      continue;
    }
    if (leading && !h.description) {
      const c = comment.replace(/^[-=*#\s]+/, "").trim();
      const lc = c.toLowerCase();
      // Skip the file name itself, program numbers and post-processor boilerplate.
      if (!c || lc === name || lc === basename(path).toLowerCase() || /^o\d+$/i.test(c) || /^(post|generated|machine|created|date|units?)\b/i.test(c)) continue;
      const value = c.replace(new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*[:\\-–]\\s*`, "i"), "");
      h.description = { line: n, text: raw.trim(), value: firstSentence(value) };
    }
  }
  return h;
}

function firstSentence(s: string): string {
  const m = /^(.{8,}?[.!?])(\s|$)/.exec(s);
  return (m ? m[1]! : s).slice(0, 160);
}

// ---------------------------------------------------------------------------
// README section
// ---------------------------------------------------------------------------

const PROCESS_HEADING = /\b(making|make one|make it|process|steps|how to|procedure|runbook|machining|workflow|instructions|operations|order of op|setup\s*\d|step by step)\b/i;
const SETUP_HEADING = /^setup\s*\d+|^side\s*[ab12]\b|^op\s*\d+/i;

interface Heading {
  idx: number;
  level: number;
  text: string;
}

export function pickSection(path: string, text: string): ReadmeSection {
  const all = text.split(/\r?\n/);
  const headings: Heading[] = [];
  let fence = false;
  all.forEach((l, idx) => {
    if (/^\s*```/.test(l)) fence = !fence;
    const m = !fence ? /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(l) : null;
    if (m) headings.push({ idx, level: m[1]!.length, text: m[2]!.trim() });
  });
  const endOf = (h: Heading) => headings.find((x) => x.idx > h.idx && x.level <= h.level)?.idx ?? all.length;
  const take = (from: number, to: number) =>
    all
      .slice(from, to)
      .map((t, i) => ({ n: from + i + 1, text: t.trimEnd(), used: false }))
      .filter((l) => l.text.trim() !== "" && !/^\s*<!--.*-->\s*$/.test(l.text) && !/^\s*```/.test(l.text));
  // Score: an explicit process heading beats "Setup N" (which may be one of several setups).
  const scored = headings
    .filter((h) => h.level > 1 || headings.length === 1)
    .map((h) => ({ h, score: PROCESS_HEADING.test(h.text) ? (SETUP_HEADING.test(h.text) ? 1 : 2) : 0 }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || a.h.idx - b.h.idx);
  const best = scored[0]?.h;
  if (best) {
    let end = endOf(best);
    // "## Setup 1", "## Setup 2", …: take the run of sibling setup sections together.
    if (SETUP_HEADING.test(best.text)) {
      for (const h of headings.filter((x) => x.idx >= end && x.level === best.level)) {
        if (h.idx !== end || !SETUP_HEADING.test(h.text)) break;
        end = endOf(h);
      }
    }
    return { path, heading: best.text, how: "heading", lines: take(best.idx, end) };
  }
  // The first numbered list (2+ items), with the heading above it if any.
  const isItem = (l: string) => /^\s{0,3}\d+[.)]\s+\S/.test(l);
  for (let i = 0; i < all.length; i++) {
    if (!isItem(all[i]!)) continue;
    let j = i;
    let items = 0;
    while (j < all.length && (isItem(all[j]!) || /^\s{2,}\S/.test(all[j]!) || (all[j]!.trim() === "" && j + 1 < all.length && (isItem(all[j + 1]!) || /^\s{2,}\S/.test(all[j + 1]!))))) {
      if (isItem(all[j]!)) items++;
      j++;
    }
    if (items >= 2) {
      const above = [...headings].reverse().find((h) => h.idx < i);
      return { path, heading: above?.text, how: "list", lines: take(i, j) };
    }
    i = j;
  }
  return { path, heading: undefined, how: "none", lines: take(0, Math.min(all.length, 80)) };
}

function findReadme(paths: string[]): string | undefined {
  const root = paths.filter((p) => !p.includes("/"));
  return (
    root.find((p) => /^readme\.md$/i.test(p)) ??
    root.find(isReadme) ??
    root.find((p) => /\.(md|markdown)$/i.test(p) && /process|runbook|steps|making|setup/i.test(p)) ??
    paths.find(isReadme)
  );
}

// ---------------------------------------------------------------------------
// scanPart
// ---------------------------------------------------------------------------

function readSmall(abs: string, size: number): Buffer | undefined {
  try {
    return size > MAX_GCODE_BYTES ? undefined : readFileSync(abs);
  } catch {
    return undefined;
  }
}

function minutes(sec: number | undefined): string | undefined {
  if (sec === undefined) return undefined;
  if (sec < 60) return `${Math.max(1, Math.round(sec))} s`;
  const m = Math.round(sec / 60);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
}

export { minutes as durationText };

/** Walk a Part repo or folder and summarize it. Never writes. */
export function scanPart(dir: string): PartScan {
  const paths = walk(dir);
  const details: Record<string, FileDetail> = {};
  const files: ScannedFile[] = [];
  for (const path of paths) {
    const abs = join(dir, path);
    let size = 0;
    try {
      size = statSync(abs).size;
    } catch {
      continue;
    }
    let kind = kindOf(path);
    const bytes = size < 1024 || kind === "gcode" || kind === "doc" ? readSmall(abs, size) : undefined;
    const lfs = bytes !== undefined && size < 1024 && LFS_POINTER.test(bytes.toString("utf8"));
    const d: FileDetail = { path, kind, lfs, size, header: undefined, stats: undefined, selects: [], stores: [], probes: 0, text: undefined };
    const notes: string[] = [];
    if (lfs) {
      const real = /\bsize (\d+)/.exec(bytes!.toString("utf8"))?.[1];
      notes.push(`large file stored in Git LFS, not fetched${real ? ` (${(Number(real) / 1e6).toFixed(1)} MB)` : ""}`);
    } else if (kind === "gcode" && bytes) {
      const text = bytes.toString("utf8");
      d.text = text;
      d.header = parseHeader(text, path);
      try {
        d.stats = analyzeGcode(text);
      } catch {
        d.stats = undefined;
      }
      d.selects = selectedWcs(text);
      d.stores = storedWcs(text, d.selects[0] ?? "G54");
      const codeLines = text.split(/\r?\n/).map(codeOf).filter(Boolean);
      d.probes = codeLines.filter((c) => /\bG\s*38\.[2-5]\b/i.test(c)).length;
      const spindle = codeLines.some((c) => /\bM\s*0*[34](?![.\d])/i.test(c));
      if (d.probes > 0 && !spindle) {
        kind = "probe-gcode";
        d.kind = kind;
        const g10 = codeLines.filter((c) => /\bG\s*0*10(?![.\d])/i.test(c) && /\bL\s*20(?![.\d])/i.test(c));
        const p = g10.length ? ` then G10 L20 ${[...new Set(g10.map((c) => /\bP\s*\d+/i.exec(c)?.[0]?.replace(/\s+/g, "").toUpperCase() ?? "P0"))].join("/")}` : "";
        const kinds = [...new Set(codeLines.flatMap((c) => /\bG\s*38\.[2-5]\b/i.exec(c)?.[0]?.replace(/\s+/g, "").toUpperCase() ?? []))].join("/");
        notes.push(`probing only: ${d.probes} × ${kinds}${p}`);
        notes.push("becomes a probe step");
      }
      for (const t of d.header.tools) notes.push(`T${t.number}${t.diameter !== undefined ? ` Ø${fmt(t.diameter)}` : ""}${t.type ? ` ${t.type}` : ""}`);
      if (d.header.toolpaths.length) notes.push(`toolpaths: ${d.header.toolpaths.map((t) => t.name).join(", ")}`);
      if (d.header.origin) notes.push(`origin: ${d.header.origin.value}`);
      const b = d.stats?.bounds;
      if (b && kind === "gcode") notes.push(`Z ${fmt(b.max.z, 2)} to ${fmt(b.min.z, 2)}`);
      if (d.header.description) notes.push(d.header.description.value);
      if ((d.stats?.errors ?? 0) > 0) notes.push(`${d.stats!.errors} line(s) the interpreter could not read`);
    } else if (kind === "gcode" && !bytes) notes.push(`large file, not fetched (${(size / 1e6).toFixed(1)} MB; the scan reads up to ${MAX_GCODE_BYTES / 1024 / 1024} MB)`);
    else if (kind === "model") notes.push("model · shown on the bed");
    details[path] = d;
    const wcs = d.selects.length ? d.selects : kind === "gcode" || kind === "probe-gcode" ? ["G54" as WcsSlot] : [];
    files.push({
      path,
      kind,
      tools: d.header?.tools.length ? d.header.tools.map((t) => t.number) : (d.stats?.tools ?? []),
      wcs: [...wcs],
      estimatedSec: d.stats?.estimatedSec,
      stock: d.header?.stock ? `stock ${d.header.stock.value} (Makera header)` : undefined,
      notes,
    });
  }
  const readmePath = findReadme(paths.filter((p) => !details[p]?.lfs));
  let section: ReadmeSection | undefined;
  if (readmePath) {
    try {
      section = pickSection(readmePath, readFileSync(join(dir, readmePath), "utf8"));
    } catch {
      section = undefined;
    }
  }
  return { dir, files, details, section, readme: section ? { path: section.path, heading: section.heading, lines: section.lines } : undefined };
}
