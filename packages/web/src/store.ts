import { create } from "zustand";
import type { ConnectionState, ConsoleLine, Diagnose, FileEntry, MachineIdentity, MachineStatus } from "@mc/protocol";

export type LinkState = "open" | "connecting" | "closed";

export interface UiState {
  /** browser <-> server socket */
  link: LinkState;
  readOnly: boolean;
  connection: ConnectionState;
  identity: MachineIdentity | undefined;
  status: MachineStatus | undefined;
  diagnose: Diagnose | undefined;
  console: ConsoleLine[];
  filesDir: string;
  files: FileEntry[] | undefined;
  lastError: string | undefined;
}

export const useStore = create<UiState>(() => ({
  link: "connecting",
  readOnly: false,
  connection: "disconnected",
  identity: undefined,
  status: undefined,
  diagnose: undefined,
  console: [],
  filesDir: "/sd/gcodes",
  files: undefined,
  lastError: undefined,
}));

const MAX_CONSOLE = 1000;
export function appendConsole(lines: ConsoleLine[]): void {
  useStore.setState((s) => ({ console: [...s.console, ...lines].slice(-MAX_CONSOLE) }));
}
