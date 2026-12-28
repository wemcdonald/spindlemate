import { useMissingTools } from "../tools/StockChips.tsx";
import { useMemo, useState } from "react";
import { DEFAULT_SAFETY_CONFIG, zRebasedText, type LibraryFile, type WcsName } from "@spindlemate/protocol";
import { useRunBlock } from "../../gate.ts";
import { useStore } from "../../store.ts";
import { send } from "../../ws.ts";
import { overrunText, travelCheck, type TravelCheck, type TravelInput } from "./travel.ts";

/** Start a library file on the machine (the Files panel and the job strip both go through here). */
export function runLibraryFile(id: string): void {
  send({ type: "runLibraryFile", id });
}

export type TravelContext = Omit<TravelInput, "bounds" | "fileWcs">;

/** Everything the travel check needs besides the file: offsets, TLO, live position, travel limits. */
export function useTravelContext(): TravelContext {
  const travel = useStore((s) => s.settings?.safety.travel) ?? DEFAULT_SAFETY_CONFIG.travel;
  const wcsOffsets = useStore((s) => s.wcsOffsets);
  const activeWcs = useStore((s) => s.activeWcs);
  const tlo = useStore((s) => s.toolState?.tlo ?? s.status?.tool?.tlo);
  // mpos − wpos only changes with the offset: rounding keeps jogs from recomputing on every report
  const d = (m: number | undefined, w: number | undefined) => (m !== undefined && w !== undefined ? Math.round((m - w) * 1000) : undefined);
  const dx = useStore((s) => d(s.status?.mpos.x, s.status?.wpos.x));
  const dy = useStore((s) => d(s.status?.mpos.y, s.status?.wpos.y));
  const dz = useStore((s) => d(s.status?.mpos.z, s.status?.wpos.z));
  return useMemo(
    () => ({
      activeWcs,
      wcsOffsets,
      tlo,
      live: dx !== undefined && dy !== undefined && dz !== undefined ? { x: dx / 1000, y: dy / 1000, z: dz / 1000 } : undefined,
      travel,
    }),
    [activeWcs, wcsOffsets, tlo, dx, dy, dz, travel],
  );
}

export function checkFile(file: LibraryFile | undefined, ctx: TravelContext): TravelCheck {
  return travelCheck({ ...ctx, bounds: file?.stats?.bounds, fileWcs: file?.stats?.wcs ?? [] });
}

/** Travel check for a library file against the live offsets and the safety travel limits. */
export function useTravelCheck(file: LibraryFile | undefined): TravelCheck {
  const ctx = useTravelContext();
  return useMemo(() => checkFile(file, ctx), [file, ctx]);
}

export const isClearlyOut = (c: TravelCheck): boolean => c.kind === "outside" && c.clearly;

/**
 * Run with the same disabled reasons everywhere (useRunBlock). Information only, except when the
 * toolpath is clearly outside travel: then it asks "Run anyway?" first.
 */
export function RunFileButton({ file, label = "Run", className }: { file: LibraryFile; label?: string; className?: string | undefined }) {
  const block = useRunBlock();
  const check = useTravelCheck(file);
  const missing = useMissingTools(file.stats?.headerTools);
  const [asking, setAsking] = useState(false);
  const zRebased = useStore((s) => s.zRebased);
  const activeWcs = useStore((s) => s.activeWcs);
  // Origins the file cuts in whose Z zero no longer matches tools measured since (a later Z zero with another tool in).
  const uses: string[] = file.stats?.wcs.length ? file.stats.wcs : activeWcs ? [activeWcs] : [];
  const rebased = uses.flatMap((w) => (zRebased[w] !== undefined ? [`${zRebasedText(w as WcsName, zRebased[w])}.`] : []));
  const out = check.kind === "outside" && check.clearly ? check : undefined;
  // Things to confirm before running: a clearly-outside toolpath, tools Will has none of, a Z plunge
  // before the file moves over the work (onto the tool setter after a tool change).
  const plunge = file.stats?.entryPlunges?.[0];
  const reasons = [
    ...(plunge ? [`Line ${plunge.line} (${plunge.text}) lowers Z before moving over the work${plunge.afterToolChange ? ": after M6 the head is over the tool setter" : ""}.`] : []),
    ...(out ? ["Outside travel."] : []),
    ...(missing ? [`Needs ${missing}, and your tools have none.`] : []),
    ...rebased,
  ];
  if (asking && block === undefined) {
    return (
      <span className="confirm run-anyway" role="group" aria-label="Confirm run">
        <span className="small warnx" title={out ? overrunText(out.over) : missing ? "From the file's header. Run it if you have one that isn't in your list." : undefined}>
          {reasons.join(" ")} Run anyway?
        </span>
        <button
          className="danger small"
          onClick={() => {
            setAsking(false);
            runLibraryFile(file.id);
          }}
        >
          Run anyway
        </button>
        <button className="small" onClick={() => setAsking(false)}>
          Cancel
        </button>
      </span>
    );
  }
  const why = [...(plunge ? [`Line ${plunge.line} (${plunge.text}) lowers Z before the file moves over the work, so the tool goes down wherever the head is (over the tool setter after a tool change).`] : []), ...(out ? [`The toolpath goes past machine travel (${overrunText(out.over)}).`] : []), ...(missing ? [`It needs ${missing}, which your tools don't have.`] : []), ...rebased];
  return (
    <button
      className={`primary ${className ?? ""}`}
      disabled={block !== undefined}
      title={block ?? (why.length ? `${why.join(" ")} You'll be asked first.` : `Run ${file.name} on the machine`)}
      onClick={() => (reasons.length ? setAsking(true) : runLibraryFile(file.id))}
    >
      {label}
    </button>
  );
}
