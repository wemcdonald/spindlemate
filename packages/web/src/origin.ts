/**
 * The work origin the open Part's run needs now (the current step's setup's), and the commands that
 * set a work origin's axes to 0 here. Zeroing names its origin: it selects that origin first, so it
 * never writes whichever origin happens to be active.
 */
import { workOriginName, type OriginAxis, type WcsSlot } from "@spindlemate/protocol";
import { useActiveRun, useProjectStore } from "./projectStore.ts";
import { send } from "./ws.ts";

export interface RunOrigin {
  wcs: WcsSlot;
  setupName: string;
  /** "Work origin 1" */
  name: string;
}

/** The current step's setup's work origin, while the open Part has an active run. */
export function useRunOrigin(): RunOrigin | undefined {
  const partId = useProjectStore((s) => s.openPartId);
  const active = useActiveRun();
  const run = partId !== undefined && active?.partId === partId && active.status === "active" ? active : undefined;
  const process = useProjectStore((s) => (run ? s.processes[run.processId] : undefined));
  const opId = run?.cursor?.opId;
  const op = opId ? process?.ops.find((o) => o.id === opId) : undefined;
  const setup = op?.setupId ? process?.setups.find((s) => s.id === op.setupId) : undefined;
  return setup ? { wcs: setup.wcs, setupName: setup.name, name: workOriginName(setup.wcs) } : undefined;
}

export const axesWords = (axes: readonly OriginAxis[]): string => axes.map((a) => `${a.toUpperCase()}0`).join(" ");

/** Make this spot 0 on `axes` of `wcs`: select it if it isn't active, write it (G10 L20 P0), read the offsets back. */
export function zeroOrigin(wcs: string, axes: readonly OriginAxis[], active: string | undefined): void {
  if (active !== wcs) send({ type: "command", line: wcs });
  send({ type: "command", line: `G10 L20 P0 ${axesWords(axes)}` });
  send({ type: "command", line: "$#" });
  if (active !== wcs) send({ type: "command", line: "$G" });
}

/** Probe straight down from here and set `wcs` Z0 at the touch (runs at once, like the Probe panel's button). */
export function probeZeroZ(wcs: WcsSlot): void {
  send({ type: "routineSubmit", routine: { routine: "probeZ", opts: { fromHere: true, maxDepth: 30, feed: 100, zeroWcs: wcs } }, start: true });
}
