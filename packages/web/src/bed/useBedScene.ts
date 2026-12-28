import { useEffect, useMemo, useState } from "react";
import { DEFAULT_SAFETY_CONFIG, isRotarySetup, resolveRotary, type ResolvedRotary, type Setup, type Vec3 } from "@spindlemate/protocol";
import { useStore } from "../store.ts";
import { useActiveRun, useProjectStore } from "../projectStore.ts";
import { useUi } from "../ui.ts";
import { buildRotaryScene } from "./rotary.ts";
import { placementMatrix } from "./model.ts";
import { chooseModel, setupForRun } from "./partContext.ts";
import { parse } from "../preview/parse.ts";
import type { PreviewData } from "../preview/build.ts";
import {
  activeOffset,
  buildOrigins,
  buildPlanMoves,
  buildProbes,
  buildZMarks,
  finite3,
  inferStock,
  latestTopZ,
  placeToolpath,
  type BedInput,
  type BedScene,
  type Envelope,
  type ModelScene,
} from "./scene.ts";

// ---------------------------------------------------------------------------
// loaded file toolpath (fetched + interpreted once per file id)
// ---------------------------------------------------------------------------

export interface ToolpathLoad {
  id: string;
  state: "loading" | "ready" | "error";
  data: PreviewData | undefined;
  message: string | undefined;
}

const cache = new Map<string, Promise<PreviewData>>();

function loadToolpath(id: string): Promise<PreviewData> {
  let p = cache.get(id);
  if (!p) {
    p = (async () => {
      const res = await fetch(`/api/files/${encodeURIComponent(id)}/content`, { credentials: "same-origin" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return parse(await res.text());
    })();
    p.catch(() => cache.delete(id));
    cache.set(id, p);
    // keep the cache small: a few recent files
    while (cache.size > 4) {
      const first = cache.keys().next().value;
      if (first === undefined) break;
      cache.delete(first);
    }
  }
  return p;
}

export function useToolpath(id: string | undefined): ToolpathLoad | undefined {
  const [load, setLoad] = useState<ToolpathLoad | undefined>(undefined);
  useEffect(() => {
    if (id === undefined) {
      setLoad(undefined);
      return;
    }
    let dead = false;
    setLoad({ id, state: "loading", data: undefined, message: undefined });
    loadToolpath(id).then(
      (data) => !dead && setLoad({ id, state: "ready", data, message: data.kinds.length === 0 ? "No toolpath in file" : undefined }),
      (e: unknown) => !dead && setLoad({ id, state: "error", data: undefined, message: e instanceof Error ? e.message : String(e) }),
    );
    return () => {
      dead = true;
    };
  }, [id]);
  return load;
}

// ---------------------------------------------------------------------------
// scene
// ---------------------------------------------------------------------------

function useVec(x: number | undefined, y: number | undefined, z: number | undefined): Vec3 | undefined {
  return useMemo(() => {
    const v = x === undefined || y === undefined || z === undefined ? undefined : { x, y, z };
    return finite3(v) ? v : undefined;
  }, [x, y, z]);
}

/** The setup of the run being followed (its current or next op's). */
export function useBedSetup(): Setup | undefined {
  const run = useActiveRun();
  const processes = useProjectStore((s) => s.processes);
  const process = run ? processes[run.processId] : undefined;
  return useMemo(() => setupForRun(run, process), [run, process]);
}

/** Is the bed in 4th-axis mode, and where is the axis? (Shared by the bed and its "4th axis" chip.) */
export function useResolvedRotary(setup: Setup | undefined, fileHasA: boolean): ResolvedRotary {
  const wcsOffsets = useStore((s) => s.wcsOffsets);
  const firmwareRotary = useProjectStore((s) => s.rotary);
  const rotaryManual = useUi((s) => s.rotaryManual);
  const dims = useUi((s) => s.rotaryDims);
  return useMemo(
    () => resolveRotary({ firmware: firmwareRotary, setup, wcsOffsets, fileHasA, manual: rotaryManual, defaults: { headX: dims.headX, axisY: dims.axisY, axisZ: dims.axisZ } }),
    [firmwareRotary, setup, wcsOffsets, fileHasA, rotaryManual, dims],
  );
}

/** Is the 4th axis in play right now: same answer as the bed and its "4th axis" chip. */
export function useRotaryOn(): ResolvedRotary {
  const previewId = useStore((s) => s.previewId);
  const load = useToolpath(previewId);
  const setup = useBedSetup();
  return useResolvedRotary(setup, load?.state === "ready" && load.data?.angles !== undefined);
}

/**
 * Should the jog pad and Moves offer A? Yes in 4th-axis mode, and also when nothing has turned the
 * rotary off and the machine can drive A (firmware says capable, or A reads non-zero): jogging A
 * mustn't depend on a Part run being active.
 */
export function useJogA(): { show: boolean; reason: string } {
  const rotary = useRotaryOn();
  const firmware = useProjectStore((s) => s.rotary);
  const a = useStore((s) => s.status?.wpos.a);
  if (rotary.on) return { show: true, reason: rotary.reason };
  if (rotary.source === "manual" || rotary.source === "firmware") return { show: false, reason: rotary.reason };
  if (firmware?.capable === true) return { show: true, reason: "the machine supports a 4th axis" };
  if (a !== undefined && Number.isFinite(a) && a !== 0) return { show: true, reason: "A reads " + a.toFixed(1) + "°" };
  return { show: false, reason: rotary.reason };
}

/**
 * The live bed scene. Each piece is memoized on primitive inputs so a status report with an
 * unchanged position doesn't rebuild plan moves or re-place the toolpath.
 */
export function useBedScene(): { scene: BedScene; toolpath: ToolpathLoad | undefined } {
  const safety = useStore((s) => s.settings?.safety);
  const mx = useStore((s) => s.status?.mpos.x);
  const my = useStore((s) => s.status?.mpos.y);
  const mz = useStore((s) => s.status?.mpos.z);
  const wx = useStore((s) => s.status?.wpos.x);
  const wy = useStore((s) => s.status?.wpos.y);
  const wz = useStore((s) => s.status?.wpos.z);
  const statusTool = useStore((s) => s.status?.tool?.number);
  const statusTlo = useStore((s) => s.status?.tool?.tlo);
  const toolState = useStore((s) => s.toolState);
  const wcsOffsets = useStore((s) => s.wcsOffsets);
  const activeWcs = useStore((s) => s.activeWcs);
  const probeHits = useStore((s) => s.probeHits);
  const planMap = useStore((s) => s.plans);
  const previewId = useStore((s) => s.previewId);
  const machineA = useStore((s) => s.status?.mpos.a);
  const statusWorkA = useStore((s) => s.status?.wpos.a);
  // part / run context: the setup in use and the part's model
  const run = useActiveRun();
  const part = useProjectStore((s) => s.part);
  const openPartId = useProjectStore((s) => s.openPartId);
  const dims = useUi((s) => s.rotaryDims);
  const pick = useUi((s) => s.bedModelPick);

  const travel: Envelope = safety?.travel ?? DEFAULT_SAFETY_CONFIG.travel;
  const clearanceZ = safety?.clearanceZ ?? DEFAULT_SAFETY_CONFIG.clearanceZ;
  const mpos = useVec(mx, my, mz);
  const wpos = useVec(wx, wy, wz);
  const tool = toolState?.tool ?? statusTool;
  const tlo = toolState?.tlo ?? statusTlo;
  const plans = useMemo(() => Object.values(planMap), [planMap]);
  const load = useToolpath(previewId);

  const base: Omit<BedInput, "toolpath" | "stock" | "plans" | "probeHits" | "rotary" | "model"> = useMemo(
    () => ({ travel, clearanceZ, mpos, wpos, tool, tlo, wcsOffsets, activeWcs }),
    [travel, clearanceZ, mpos, wpos, tool, tlo, wcsOffsets, activeWcs],
  );
  const origins = useMemo(() => buildOrigins(base), [base]);
  const planMoves = useMemo(() => buildPlanMoves({ ...base, plans, probeHits, stock: undefined, toolpath: undefined, rotary: undefined, model: undefined }), [base, plans, probeHits]);
  const probes = useMemo(() => buildProbes({ plans, probeHits }), [plans, probeHits]);
  const setup = useBedSetup();
  const stock = useMemo(() => inferStock({ stock: setup?.stock, plans }, probes), [setup, plans, probes]);

  // --- rotary: setup → toolpath A moves → manual chip; axis from stock / WCS / firmware / defaults
  const fileHasA = load?.state === "ready" && load.data?.angles !== undefined;
  const resolved = useResolvedRotary(setup, fileHasA);
  // work A of the setup: the status reading when its WCS is active, else machine A − its A offset
  const workA = setup && activeWcs !== undefined && activeWcs !== setup.wcs ? (machineA ?? 0) - (wcsOffsets[setup.wcs]?.a ?? 0) : (statusWorkA ?? machineA);
  const rotary = useMemo(() => (resolved.on ? buildRotaryScene(resolved, dims, machineA, workA) : undefined), [resolved, dims, machineA, workA]);
  const wrapY = resolved.on ? resolved.axisY : undefined;
  const wrapZ = resolved.on ? resolved.axisZ : undefined;

  const off = activeOffset(base);
  const ox = off?.x, oy = off?.y, oz = off?.z;
  const toolpath = useMemo(() => {
    const d = load?.state === "ready" ? load.data : undefined;
    if (!d || d.kinds.length === 0) return undefined;
    const o = ox === undefined || oy === undefined || oz === undefined ? undefined : { x: ox, y: oy, z: oz };
    return placeToolpath(d, o, travel, wrapY !== undefined && wrapZ !== undefined ? { axisY: wrapY, axisZ: wrapZ } : undefined);
  }, [load, ox, oy, oz, travel, wrapY, wrapZ]);

  // --- part model: Part tab pick → setup model → part default, at the setup's (else active) work zero
  const modelPartId = run?.partId ?? openPartId;
  const manifest = part && part.id === modelPartId ? part.manifest : undefined;
  const version = part && part.id === modelPartId ? part.head : undefined;
  const choice = useMemo(() => chooseModel(modelPartId, manifest, setup, pick), [modelPartId, manifest, setup, pick]);
  const zeroName = setup?.wcs ?? activeWcs ?? "G54";
  const zero = origins.find((o) => o.name === zeroName)?.pos;
  const zx = zero?.x, zy = zero?.y, zz = zero?.z;
  const spinOn = resolved.on && (setup ? isRotarySetup(setup) : true);
  const spinDeg = spinOn ? (workA ?? 0) : undefined;
  const model = useMemo<ModelScene | undefined>(() => {
    if (!choice) return undefined;
    const z0 = zx === undefined || zy === undefined || zz === undefined ? undefined : { x: zx, y: zy, z: zz };
    const matrix = placementMatrix(choice.placement, z0);
    if (!matrix) return undefined;
    const spin = spinDeg !== undefined ? { axisY: resolved.axisY, axisZ: resolved.axisZ, deg: spinDeg } : undefined;
    return { partId: choice.partId, file: choice.placement.file, version, matrix, spin, why: choice.why };
  }, [choice, zx, zy, zz, spinDeg, resolved.axisY, resolved.axisZ, version]);

  const toolMarker = useMemo(() => (mpos ? { pos: mpos, number: tool, tlo } : undefined), [mpos, tool, tlo]);
  const topZ = useMemo(() => latestTopZ(plans), [plans]);

  const scene = useMemo<BedScene>(() => {
    const b = { travel, clearanceZ, tool: toolMarker, origins, stock, planMoves, probes, toolpath, rotary, model };
    return {
      ...b,
      violations: { plan: planMoves.filter((m) => m.out).length, toolpath: toolpath?.outSegments ?? 0 },
      zMarks: buildZMarks(b, topZ),
    };
  }, [travel, clearanceZ, toolMarker, origins, stock, planMoves, probes, toolpath, topZ, rotary, model]);

  return { scene, toolpath: load };
}
