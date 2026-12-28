import type { PartDetail, Process, Run } from "@spindlemate/protocol";
import { useProjectStore } from "../../projectStore.ts";

/** The open Part's saved process (process.yaml), newest version, if the server has sent it. */
export function partProcess(processes: Readonly<Record<string, Process>>, part: PartDetail | undefined): Process | undefined {
  if (!part) return undefined;
  // the store keeps one (the latest) object per process id
  const listed = part.processes[0]?.id;
  if (listed !== undefined && processes[listed]) return processes[listed];
  return Object.values(processes).find((p) => p.partId === part.id);
}

export function useOpenPart(): PartDetail | undefined {
  return useProjectStore((s) => s.part);
}

export function usePartProcess(part: PartDetail | undefined): Process | undefined {
  return useProjectStore((s) => partProcess(s.processes, part));
}

/** Runs of this Part, newest first. */
export function partRuns(runs: Readonly<Record<string, Run>>, partId: string | undefined, processId: string | undefined): Run[] {
  return Object.values(runs)
    .filter((r) => (partId !== undefined && r.partId === partId) || (processId !== undefined && r.processId === processId))
    .sort((a, b) => b.createdAt - a.createdAt);
}

export function gcodeFiles(part: PartDetail | undefined): string[] {
  return part ? part.files.filter((f) => f.kind === "gcode").map((f) => f.path) : [];
}
