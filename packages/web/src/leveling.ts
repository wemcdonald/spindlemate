import { create } from "zustand";
import type { LevelingState } from "@spindlemate/protocol";

/** Auto-leveling as the server sees it (`leveling` over the socket, on connect and on change). */
export const useLeveling = create<{ state: LevelingState | undefined }>(() => ({ state: undefined }));

export function setLeveling(state: LevelingState): void {
  useLeveling.setState({ state });
}
