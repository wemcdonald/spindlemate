import { create } from "zustand";
import { parseOffsets, parseProbeLine } from "@spindlemate/protocol";
import type {
  AiLock,
  ConnectionState,
  CopilotConversationSummary,
  CopilotDisplayMessage,
  CodeRunAsk,
  ConsoleLine,
  Diagnose,
  FileEntry,
  HumanRequest,
  JobState,
  LibraryFile,
  MachineIdentity,
  MachineStatus,
  OffsetChange,
  Plan,
  ProbeResult,
  ProbeState,
  PublicSettings,
  ReadoutExplanation,
  RunStatus,
  SessionInfo,
  ToolState,
  WcsName,
  WcsOffset,
} from "@spindlemate/protocol";

export type LinkState = "open" | "connecting" | "closed";
export type ReadoutAxis = ReadoutExplanation["axis"];

export interface UiState {
  /** browser <-> server socket */
  link: LinkState;
  readOnly: boolean;
  /** Server's inference (the Z1 can't be asked): true after a clean $H this power cycle. */
  homed: boolean | undefined;
  /** Remembered from before a server restart, not seen on this connection. */
  homedRestored: boolean;
  connection: ConnectionState;
  identity: MachineIdentity | undefined;
  status: MachineStatus | undefined;
  /** Date.now() when the last status report arrived (drives the live pill and staleness). */
  statusAt: number | undefined;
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
  /** plans by id */
  plans: Record<string, Plan>;
  conversations: CopilotConversationSummary[];
  /** conversation shown in the chat panel; undefined = a fresh one the server creates on first send */
  conversationId: string | undefined;
  messages: CopilotDisplayMessage[];
  /** assistant text streamed so far in the running turn */
  streaming: string;
  /** a copilot turn is in flight */
  turnRunning: boolean;
  /** commands the copilot wants to run in a Part, waiting for Will's OK */
  codeAsks: CodeRunAsk[];
  /** tool calls of the running turn that have no result yet */
  liveTools: { id: string; name: string }[];

  // --- machine-state extensions (server may not send these yet; all tolerate absence) ---
  /** active tool / TLO / REFMZ from M498, when the server reports it */
  toolState: ToolState | undefined;
  probeState: ProbeState | undefined;
  /** offset/TLO changes with their cause, oldest first */
  offsetChanges: OffsetChange[];
  /** Work origins whose Z zero predates a tool-setter reference move: origin -> mm (server `zRebased`). */
  zRebased: Record<string, number>;
  /** latest server answer to `explainReadout`, per axis */
  explanations: Partial<Record<ReadoutAxis, ReadoutExplanation>>;
  aiLock: AiLock | undefined;
  /** what the process/run engine wants from the human right now */
  humanRequests: HumanRequest[];
  /** run statuses by id (just enough to know whether a run is active; the project slice owns runs) */
  runStatus: Record<string, RunStatus>;
  /** WCS offsets seen in `$#` replies on the console (machine = work + offset) */
  wcsOffsets: Partial<Record<WcsName, WcsOffset>>;
  /** active WCS seen in a `$G` reply; undefined = not seen (assume G54) */
  activeWcs: WcsName | undefined;
  /** probe contacts seen on the console, newest last */
  probeHits: (ProbeResult & { at: number })[];
}

export interface Toast {
  id: number;
  level: "info" | "success" | "warning" | "error";
  title: string;
  body: string | undefined;
  /** The condition it reports (from the server): a newer toast with the topic replaces it, and resolveToasts takes it down. */
  topic?: string | undefined;
  /** Stays until dismissed, even as an error that would otherwise time out (STOP not sent). */
  sticky?: boolean;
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
  homed: undefined,
  homedRestored: false,
  connection: "disconnected",
  identity: undefined,
  status: undefined,
  statusAt: undefined,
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
  plans: {},
  conversations: [],
  conversationId: undefined,
  messages: [],
  streaming: "",
  codeAsks: [],
  turnRunning: false,
  liveTools: [],
  toolState: undefined,
  probeState: undefined,
  offsetChanges: [],
  zRebased: {},
  explanations: {},
  aiLock: undefined,
  humanRequests: [],
  runStatus: {},
  wcsOffsets: {},
  activeWcs: undefined,
  probeHits: [],
}));

let toastSeq = 0;
export function addToast(t: Omit<Toast, "id">): void {
  useStore.setState((s) => ({ toasts: [...s.toasts.filter((o) => t.topic === undefined || o.topic !== t.topic), { ...t, id: ++toastSeq }].slice(-8) }));
}
/** The server says the condition behind these toasts went away, or Will moved past it. */
export function resolveToasts(topic: string): void {
  useStore.setState((s) => (s.toasts.some((t) => t.topic === topic) ? { toasts: s.toasts.filter((t) => t.topic !== topic) } : {}));
}
export function dismissToast(id: number): void {
  useStore.setState((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
}

const MAX_CONSOLE = 1000;
const MAX_HITS = 50;
const MAX_CHANGES = 200;

/** Machine replies we learn state from: `$#` offset lines, `$G` modal state, probe contacts. */
function learnFromConsole(lines: ConsoleLine[]): Partial<UiState> {
  const s = useStore.getState();
  let wcs = s.wcsOffsets;
  let active = s.activeWcs;
  let hits = s.probeHits;
  for (const l of lines) {
    if (l.dir !== "in") continue;
    const t = l.text.trim();
    if (!t.startsWith("[")) continue;
    const prb = parseProbeLine(t);
    if (prb) {
      if (prb.success) hits = [...hits, { ...prb, at: l.ts }].slice(-MAX_HITS);
      continue;
    }
    // `$G`: the Z1 answers "[G0 G54 G17 G21 G90 G94 M0 M5 M9 T1 F… S…]" (SimpleShell.cpp); Grbl "[GC:…]"
    if (/^\[(?:GC:)?G[0-3]\s/.test(t)) {
      const m = /\bG5[4-9](?:\.[123])?\b/.exec(t);
      if (m) active = m[0] as WcsName;
      continue;
    }
    const o = parseOffsets([t]);
    if (Object.keys(o.wcs).length > 0) wcs = { ...wcs, ...o.wcs };
  }
  const patch: Partial<UiState> = {};
  if (wcs !== s.wcsOffsets) patch.wcsOffsets = wcs;
  if (active !== s.activeWcs) patch.activeWcs = active;
  if (hits !== s.probeHits) patch.probeHits = hits;
  return patch;
}

export function appendConsole(lines: ConsoleLine[]): void {
  const learned = learnFromConsole(lines);
  useStore.setState((s) => ({ ...learned, console: [...s.console, ...lines].slice(-MAX_CONSOLE) }));
}

export function addOffsetChange(c: OffsetChange): void {
  useStore.setState((s) => ({ offsetChanges: [...s.offsetChanges.filter((x) => x.id !== c.id), c].slice(-MAX_CHANGES) }));
}

const ACTIVE_RUN: readonly RunStatus[] = ["active", "paused"];
export const isRunActive = (s: UiState): boolean => Object.values(s.runStatus).some((r) => ACTIVE_RUN.includes(r));
