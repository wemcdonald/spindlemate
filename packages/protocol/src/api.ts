/**
 * Browser <-> server WebSocket contract (`/ws`). JSON messages.
 */
import type { Diagnose, DiscoveryInfo, FileEntry, MachineStatus } from "./status.js";
import type { ApprovalMode, SafetyConfig } from "./plan.js";

export type ConnectionState = "disconnected" | "connecting" | "connected" | "stale" | "busy" | "released";

export interface MachineIdentity {
  host: string;
  name: string | undefined;
  model: string | undefined;
  serial: string | undefined;
  firmware: string | undefined;
}

export interface ConsoleLine {
  ts: number;
  dir: "out" | "in" | "info" | "error";
  /** who sent it (for "out") */
  source: "ui" | "server" | "copilot" | "mcp" | undefined;
  text: string;
}

export type JogAxis = "x" | "y" | "z" | "a";

/** Summary computed from the G-code interpreter (absent if analysis failed). */
export interface FileStats {
  lines: number;
  /** work-coordinate bounds, mm */
  bounds: { min: { x: number; y: number; z: number }; max: { x: number; y: number; z: number } } | undefined;
  estimatedSec: number;
  tools: number[];
  wcs: string[];
  spindleMax: number;
  warnings: number;
  errors: number;
}

export interface LibraryFile {
  id: string;
  name: string;
  size: number;
  md5: string;
  addedAt: number;
  stats: FileStats | undefined;
}

export type JobPhase = "idle" | "uploading" | "starting" | "running" | "paused" | "toolchange" | "done" | "failed" | "aborted";

export interface JobState {
  phase: JobPhase;
  /** SD path of the job */
  path: string | undefined;
  libraryId: string | undefined;
  upload: { sent: number; total: number } | undefined;
  message: string | undefined;
  startedAt: number | undefined;
  endedAt: number | undefined;
}

/** server -> browser */
export type ServerMessage =
  | {
      type: "hello";
      readOnly: boolean;
      connection: ConnectionState;
      identity: MachineIdentity | undefined;
      status: MachineStatus | undefined;
      diagnose: Diagnose | undefined;
      console: ConsoleLine[];
      library: LibraryFile[];
      job: JobState;
    }
  | { type: "status"; status: MachineStatus }
  | { type: "diagnose"; diagnose: Diagnose }
  | { type: "connection"; connection: ConnectionState; identity: MachineIdentity | undefined; discovered: DiscoveryInfo | undefined }
  | { type: "console"; line: ConsoleLine }
  | { type: "files"; dir: string; entries: FileEntry[] }
  | { type: "library"; files: LibraryFile[] }
  | { type: "job"; job: JobState }
  | { type: "notify"; level: "info" | "success" | "warning" | "error"; title: string; body: string | undefined }
  | { type: "error"; message: string }
  | { type: "settings"; settings: PublicSettings };

/** browser -> server */
export type ClientMessage =
  | { type: "command"; line: string }
  | { type: "realtime"; action: "hold" | "resume" | "reset" | "status" }
  | { type: "home" }
  | { type: "unlock" }
  | { type: "jogStep"; axis: JogAxis; distance: number; feed: number }
  | { type: "jogStart"; axis: JogAxis; direction: 1 | -1; feed: number }
  | { type: "jogStop" }
  | { type: "heartbeat" }
  | { type: "listFiles"; dir: string }
  | { type: "diagnose" }
  | { type: "release" }
  | { type: "reconnect" }
  | { type: "runLibraryFile"; id: string }
  | { type: "runSdFile"; path: string }
  | { type: "jobPause" }
  | { type: "jobResume" }
  | { type: "jobAbort" }
  | { type: "deleteLibraryFile"; id: string }
  | { type: "deleteSdFile"; path: string }
  | { type: "override"; kind: "feed" | "spindle"; percent: number };

// --- settings, auth, events (REST under /api) ---

export type AiProvider = "anthropic" | "openai";

export interface AiSettings {
  provider: AiProvider;
  model: string;
  baseUrl: string | undefined;
  apiKey: string | undefined;
}

export interface CameraSettings {
  source: "z1";
  resolution: string | undefined;
}

/** Settings as sent to the browser: secrets and hashes are replaced by booleans. */
export interface PublicSettings {
  safety: SafetyConfig;
  approvalMode: ApprovalMode;
  ai: { provider: AiProvider; model: string; baseUrl: string | undefined; hasApiKey: boolean };
  auth: { hasPassword: boolean };
  mcpTokens: { id: string; name: string; createdAt: number }[];
  camera: CameraSettings;
}

/** Body for `PUT /api/settings/ai`. `apiKey`: omit to keep the stored key, "" to clear it. */
export interface AiSettingsInput {
  provider: AiProvider;
  model: string;
  baseUrl: string | undefined;
  apiKey?: string | undefined;
}

/** `GET /api/session` */
export interface SessionInfo {
  /** A password is set, so the API requires a login. */
  authRequired: boolean;
  loggedIn: boolean;
}

/** `GET /api/events` */
export interface EventsPage {
  events: { id: number; ts: number; source: string; type: string; payload: unknown }[];
  /** Pass as `before` to fetch the next (older) page; undefined when there are no more. */
  nextBefore: number | undefined;
  /** Distinct values, for the filter dropdowns. */
  types: string[];
  sources: string[];
}
