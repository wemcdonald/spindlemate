import { isRotarySetup, levelingMaxDelta, parseActiveWcs, probeKindOf, type KnownSurface, type Offsets, type OpStatus, type Process, type RotarySnapshot, type Run, type SafetySnapshot, type Setup, type Vec3 } from "@spindlemate/protocol";
import type { MachineDriver } from "./driver.js";

/** Where the snapshot gets probe registration + signal state (MachineStateService). */
export interface ProbeStateSource {
  /** undefined = unknown (the classifier then blocks probing). */
  probeSnapshot(): SafetySnapshot["probe"];
}

/** Optional extra knowledge for the classifier (MachineStateService, the run engine). */
export interface SnapshotSources {
  /** Surfaces measured by probe touches that are still trusted. */
  surfaces?: () => KnownSurface[];
  /** The setup on the machine (the active run's current op), to find what turns with A. */
  setup?: () => Pick<Setup, "fixtureId" | "stock" | "wcs"> | undefined;
  /** The WCS's Z was re-based by a later REFMZ change, so it no longer marks a machine height. */
  wcsZRebased?: (wcs: string) => boolean;
  /** SD files that lower Z before moving over the work (library stats): SD path -> sentence. */
  fileEntries?: () => Record<string, string>;
  /** mm the tool setter's reference moved since the WCS's Z was set (MachineStateService.wcsZShift). */
  wcsZShift?: (wcs: string) => number | undefined;
  /** SD path -> the work origins a library file selects. */
  fileWcs?: () => Record<string, string[]>;
}

/**
 * Build the classifier's machine snapshot from the live driver. Reads `$#` (offsets, TLO) and
 * `$G` (active WCS) each time so predictions use current offsets; failures leave offsets empty,
 * which the classifier treats as unknown (fails closed to confirm). The active tool comes from the
 * status `T:` field; probe state from the machine-state service when given, else derived from the
 * active tool alone (signal unchecked). Known surfaces and the rotary geometry are only included
 * when `$#` read a TLO, since both are only valid for the tool length they were found with.
 */
export async function liveSnapshot(driver: MachineDriver, probes?: ProbeStateSource, extra: SnapshotSources = {}): Promise<SafetySnapshot> {
  const st = driver.lastStatus;
  const wcsOffsets: Record<string, Vec3> = {};
  let toolOffsetZ = 0;
  let activeWcs = "G54";
  let offsets: Offsets | undefined;
  const live = driver.connection === "connected" || driver.connection === "stale";
  if (live) {
    try {
      offsets = await driver.readOffsets("server");
      for (const [k, v] of Object.entries(offsets.wcs)) if (v) wcsOffsets[k] = { x: v.x, y: v.y, z: v.z };
      toolOffsetZ = offsets.tlo ?? 0;
    } catch {
      /* unknown offsets: classifier fails closed */
    }
    try {
      activeWcs = parseActiveWcs(await driver.command("$G", "server")) ?? activeWcs;
    } catch {
      /* keep default */
    }
  }
  const tool = live ? st?.tool?.number : undefined;
  let probe: SafetySnapshot["probe"];
  if (probes) probe = probes.probeSnapshot();
  else if (tool !== undefined) probe = { registered: probeKindOf(tool) !== undefined, alive: undefined };
  const tlo = offsets?.tlo;
  const surfaces = tlo !== undefined && extra.surfaces ? extra.surfaces() : undefined;
  const rotary = tlo !== undefined && offsets && extra.setup ? rotaryFor(extra.setup(), offsets, tlo, extra.wcsZRebased) : undefined;
  // Auto-leveling compensation on (status O:): the checker notes it before a file plays.
  const levelDelta = live ? levelingMaxDelta(st) : undefined;
  // Work origins whose Z zero predates a move of the tool setter's reference (only set ones).
  let zRebased: Record<string, number> | undefined;
  if (extra.wcsZShift) {
    for (const [w, o] of Object.entries(wcsOffsets)) {
      const shift = o.z !== 0 ? extra.wcsZShift(w) : undefined;
      if (shift !== undefined && Math.abs(shift) >= 0.05) (zRebased ??= {})[w] = shift;
    }
  }
  return {
    mpos: st && live ? { x: st.mpos.x, y: st.mpos.y, z: st.mpos.z } : undefined,
    homed: driver.homed === true,
    activeWcs,
    wcsOffsets,
    toolOffsetZ,
    ...(offsets?.g92 ? { g92Offset: { x: offsets.g92.x, y: offsets.g92.y, z: offsets.g92.z } } : {}),
    ...(live && st?.laser ? { laserMode: st.laser.mode } : {}),
    state: st?.state ?? "Unknown",
    tool,
    probe,
    time: Date.now(),
    ...(surfaces !== undefined && surfaces.length > 0 ? { surfaces } : {}),
    ...(rotary !== undefined ? { rotary } : {}),
    ...(levelDelta !== undefined ? { leveling: { maxDelta: levelDelta } } : {}),
    ...(extra.fileEntries ? { fileEntries: extra.fileEntries() } : {}),
    ...(extra.fileWcs ? { fileWcs: extra.fileWcs() } : {}),
    ...(zRebased !== undefined ? { zRebased } : {}),
  };
}

const nonZero = (o: { x: number; y: number; z: number } | undefined): o is { x: number; y: number; z: number } =>
  o !== undefined && (o.x !== 0 || o.y !== 0 || o.z !== 0);

/**
 * What turns with A, for a rotary setup with a cylinder stock on A. The stock gives the radius.
 * The axis height, as the machine Z the spindle reads with the active tool's tip on the axis:
 *  - the setup's work origin (a 4-axis origin has Z0 on the axis): WPos = MPos − WCS + G92 − TLO
 *    (Robot.cpp:487), so the tip is at work Z0 when MPos = WCS.z − G92.z + TLO; WCS.z − G92.z − TLO
 *    counts too, in case that sign is wrong. Skipped when a later REFMZ re-base has shifted that
 *    WCS's Z.
 *  - the stock origin, when set: it doesn't say whether it already includes a tool length, so
 *    both readings (as is, and + TLO) count.
 * The highest candidate wins (the tip must clear the highest the axis could be). Undefined when
 * nothing gives a height.
 */
export function rotaryFor(
  setup: Pick<Setup, "fixtureId" | "stock" | "wcs"> | undefined,
  offsets: Pick<Offsets, "wcs" | "g92">,
  tlo: number,
  wcsZRebased?: (wcs: string) => boolean,
): RotarySnapshot | undefined {
  if (!setup || !isRotarySetup(setup)) return undefined;
  const stock = setup.stock?.kind === "cylinder" && setup.stock.axis === "a" ? setup.stock : undefined;
  if (!stock || !(stock.diameter > 0)) return undefined;
  const cands: { z: number; from: string }[] = [];
  const w = offsets.wcs[setup.wcs];
  if (nonZero(w) && !(wcsZRebased?.(setup.wcs) ?? false)) {
    const base = w.z - (offsets.g92?.z ?? 0);
    // Both signs of TLO, as for the stock origin: a TLO sign slip must not lower the axis.
    cands.push({ z: base + tlo, from: `${setup.wcs} work origin` });
    cands.push({ z: base - tlo, from: `${setup.wcs} work origin − TLO` });
  }
  if (nonZero(stock.origin)) {
    cands.push({ z: stock.origin.z, from: "setup stock origin" });
    cands.push({ z: stock.origin.z + tlo, from: "setup stock origin + TLO" });
  }
  const ok = cands.filter((c) => Number.isFinite(c.z));
  if (ok.length === 0) return undefined;
  const top = ok.reduce((a, b) => (b.z > a.z ? b : a));
  return { axisZ: top.z, stockRadius: stock.diameter / 2, from: top.from };
}

/** Op states that mean the op's setup is on the machine now. */
const IN_PROGRESS = new Set<OpStatus>(["running", "awaiting_human"]);
/** Op states that mean the op ran (a skipped op says nothing about what was mounted). */
const RAN = new Set<OpStatus>(["passed", "overridden"]);

/**
 * The setup on the machine, from the active runs: a run's cursor op counts only when that op is
 * running or waiting on Will, or when the cursor piece's last op to finish was in the same setup
 * (the cursor may already point at the next setup before its fixture is mounted). Undefined when
 * no run says so, or two say different things.
 */
export function mountedSetup(runs: readonly Run[], processOf: (run: Run) => Process | undefined): Setup | undefined {
  const found = new Map<string, Setup>();
  for (const run of runs) {
    if (run.status !== "active" || !run.cursor) continue;
    const proc = processOf(run);
    if (!proc) return undefined; // a run we can't read: don't guess
    const cursor = run.cursor;
    const op = proc.ops.find((o) => o.id === cursor.opId);
    const setup = op?.setupId !== undefined ? proc.setups.find((x) => x.id === op.setupId) : undefined;
    if (!op || !setup) continue;
    const piece = run.pieces.find((p) => p.pieceNo === cursor.piece);
    const rec = piece?.ops.find((r) => r.opId === op.id);
    let mounted = rec !== undefined && IN_PROGRESS.has(rec.status);
    if (!mounted && piece) {
      let last: { opId: string; at: number } | undefined;
      for (const r of piece.ops) if (RAN.has(r.status) && r.finishedAt !== undefined && (last === undefined || r.finishedAt > last.at)) last = { opId: r.opId, at: r.finishedAt };
      mounted = last !== undefined && proc.ops.find((o) => o.id === last!.opId)?.setupId === setup.id;
    }
    if (mounted) found.set(`${proc.id}/${setup.id}`, setup);
  }
  return found.size === 1 ? [...found.values()][0] : undefined;
}
