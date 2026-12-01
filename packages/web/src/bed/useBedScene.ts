import { useEffect, useMemo, useState } from "react";
import { DEFAULT_SAFETY_CONFIG, type Vec3 } from "@mc/protocol";
import { useStore } from "../store.ts";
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

  const travel: Envelope = safety?.travel ?? DEFAULT_SAFETY_CONFIG.travel;
  const clearanceZ = safety?.clearanceZ ?? DEFAULT_SAFETY_CONFIG.clearanceZ;
  const mpos = useVec(mx, my, mz);
  const wpos = useVec(wx, wy, wz);
  const tool = toolState?.tool ?? statusTool;
  const tlo = toolState?.tlo ?? statusTlo;
  const plans = useMemo(() => Object.values(planMap), [planMap]);
  const load = useToolpath(previewId);

  const base: Omit<BedInput, "toolpath" | "stock" | "plans" | "probeHits"> = useMemo(
    () => ({ travel, clearanceZ, mpos, wpos, tool, tlo, wcsOffsets, activeWcs }),
    [travel, clearanceZ, mpos, wpos, tool, tlo, wcsOffsets, activeWcs],
  );
  const origins = useMemo(() => buildOrigins(base), [base]);
  const planMoves = useMemo(() => buildPlanMoves({ ...base, plans, probeHits, stock: undefined, toolpath: undefined }), [base, plans, probeHits]);
  const probes = useMemo(() => buildProbes({ plans, probeHits }), [plans, probeHits]);
  const stock = useMemo(() => inferStock({ stock: undefined, plans }, probes), [plans, probes]);
  const off = activeOffset(base);
  const ox = off?.x, oy = off?.y, oz = off?.z;
  const toolpath = useMemo(() => {
    const d = load?.state === "ready" ? load.data : undefined;
    if (!d || d.kinds.length === 0) return undefined;
    const o = ox === undefined || oy === undefined || oz === undefined ? undefined : { x: ox, y: oy, z: oz };
    return placeToolpath(d, o, travel);
  }, [load, ox, oy, oz, travel]);
  const toolMarker = useMemo(() => (mpos ? { pos: mpos, number: tool, tlo } : undefined), [mpos, tool, tlo]);
  const topZ = useMemo(() => latestTopZ(plans), [plans]);

  const scene = useMemo<BedScene>(() => {
    const b = { travel, clearanceZ, tool: toolMarker, origins, stock, planMoves, probes, toolpath };
    return {
      ...b,
      violations: { plan: planMoves.filter((m) => m.out).length, toolpath: toolpath?.outSegments ?? 0 },
      zMarks: buildZMarks(b, topZ),
    };
  }, [travel, clearanceZ, toolMarker, origins, stock, planMoves, probes, toolpath, topZ]);

  return { scene, toolpath: load };
}
