import { create } from "zustand";
import type { ServerMessage } from "@mc/protocol";

/**
 * Project slice (parts, processes, runs, travelers). Placeholder: the Run/Part UI work replaces
 * this file. ws.ts calls `handleProjectMessage` before its own handler for every server message.
 */
export interface ProjectState {
  /** open part id, as last announced by the server */
  openPartId: string | undefined;
}

export const useProjectStore = create<ProjectState>(() => ({ openPartId: undefined }));

/** Returns true when the message was a project message this slice consumed. */
export function handleProjectMessage(m: ServerMessage): boolean {
  if (m.type === "openPart") {
    useProjectStore.setState({ openPartId: m.partId });
    return true;
  }
  return false;
}
