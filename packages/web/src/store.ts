import { create } from "zustand";
import type {
  ConnectionState,
  ConsoleLine,
  Diagnose,
  FileEntry,
  JobState,
  LibraryFile,
  MachineIdentity,
  MachineStatus,
  PublicSettings,
  SessionInfo,
} from "@mc/protocol";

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
  library: LibraryFile[];
  job: JobState;
  /** library file open in the toolpath preview */
  previewId: string | undefined;
  toasts: Toast[];
  /** undefined until `/api/session` has answered */
  session: SessionInfo | undefined;
  /** undefined until `/api/settings` has loaded */
  settings: PublicSettings | undefined;
}

export interface Toast {
  id: number;
  level: "info" | "success" | "warning" | "error";
  title: string;
  body: string | undefined;
}

export const IDLE_JOB: JobState = {
  phase: "idle",
  path: undefined,
  libraryId: undefined,
  upload: undefined,
  message: undefined,
  startedAt: undefined,
  endedAt: undefined,
};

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
  library: [],
  job: IDLE_JOB,
  previewId: undefined,
  toasts: [],
  session: undefined,
  settings: undefined,
}));

let toastSeq = 0;
export function addToast(t: Omit<Toast, "id">): void {
  useStore.setState((s) => ({ toasts: [...s.toasts, { ...t, id: ++toastSeq }].slice(-8) }));
}
export function dismissToast(id: number): void {
  useStore.setState((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
}

const MAX_CONSOLE = 1000;
export function appendConsole(lines: ConsoleLine[]): void {
  useStore.setState((s) => ({ console: [...s.console, ...lines].slice(-MAX_CONSOLE) }));
}
