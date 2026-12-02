/**
 * Browser <-> server WebSocket contract (`/ws`). JSON messages.
 */
import type { Diagnose, DiscoveryInfo, FileEntry, MachineStatus } from "./status.js";
import type { ApprovalMode, Plan, PlanStatus, SafetyConfig } from "./plan.js";
import type { ProjectClientMessage, ProjectServerMessage, ReadoutExplanation } from "./project.js";
import type { OnboardingClientMessage, OnboardingServerMessage } from "./onboarding.js";
import type { GoTarget } from "./moves.js";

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
      /** Inferred since power-up (the Z1 has no homed query): true after a clean $H, false after alarm 2/15, undefined = not seen. */
      homed: boolean | undefined;
      /** homed was remembered from before a server restart/reconnect, not observed on this connection. */
      homedRestored: boolean;
      connection: ConnectionState;
      identity: MachineIdentity | undefined;
      status: MachineStatus | undefined;
      diagnose: Diagnose | undefined;
      console: ConsoleLine[];
      library: LibraryFile[];
      job: JobState;
    }
  | { type: "status"; status: MachineStatus }
  | { type: "homed"; homed: boolean | undefined; restored: boolean }
  | { type: "diagnose"; diagnose: Diagnose }
  | { type: "connection"; connection: ConnectionState; identity: MachineIdentity | undefined; discovered: DiscoveryInfo | undefined }
  | { type: "console"; line: ConsoleLine }
  | { type: "files"; dir: string; entries: FileEntry[] }
  | { type: "library"; files: LibraryFile[] }
  | { type: "job"; job: JobState }
  | { type: "notify"; level: "info" | "success" | "warning" | "error"; title: string; body: string | undefined }
  | { type: "error"; message: string }
  | { type: "settings"; settings: PublicSettings }
  | CopilotServerMessage
  | ProjectServerMessage
  | OnboardingServerMessage
  | { type: "readoutExplanation"; explanation: ReadoutExplanation };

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
  | { type: "override"; kind: "feed" | "spindle"; percent: number }
  /** Manual tool change outside a job: `M6 Tn` (T0 wired probe, T9999 3D probe). Idle and homed only. */
  | { type: "toolChange"; tool: number }
  /** Measure the active tool on the tool setter again (`M491`). */
  | { type: "toolMeasure" }
  /** End the machine's tool-change wait (`M490.2`, same as the front button). Allowed during jobs and plans. */
  | { type: "toolContinue" }
  /** Quick move (Studio parity): raise Z, then go to a named position or a work X/Y. Idle, homed, no job. */
  | { type: "goTo"; target: GoTarget; x?: number | undefined; y?: number | undefined }
  | CopilotClientMessage
  | ProjectClientMessage
  | OnboardingClientMessage;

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
  features: FeatureSettings;
}

/** Opt-in helpers (Settings → Features). Safety features are always on and not listed here. */
export interface FeatureSettings {
  /** Top-bar suggestions drawn from what you do ("Running this again? Save it as a Part"). */
  suggestions: boolean;
  /** Suggestion triggers the user chose "Don't suggest this" for. */
  neverSuggest: string[];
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

// ---------------------------------------------------------------------------
// Copilot + plans (appended). Separate unions, included at the end of ServerMessage /
// ClientMessage, so they merge cleanly with other additions.
// ---------------------------------------------------------------------------

/** One entry in a conversation's display transcript (what the chat UI renders). */
export interface CopilotDisplayMessage {
  id: string;
  ts: number;
  role: "user" | "assistant" | "tool" | "plan" | "event" | "error";
  text: string;
  /** For role "tool": tool name. */
  toolName: string | undefined;
  /** For role "plan" (and plan outcome events): the plan id. */
  planId: string | undefined;
}

export interface CopilotConversationSummary {
  id: string;
  title: string;
  provider: string;
  createdAt: number;
  updatedAt: number;
}

export type CopilotEvent =
  | { kind: "started"; conversationId: string }
  | { kind: "delta"; conversationId: string; text: string }
  | { kind: "message"; conversationId: string; message: CopilotDisplayMessage }
  | { kind: "toolCall"; conversationId: string; id: string; name: string; input: unknown }
  | { kind: "toolResult"; conversationId: string; id: string; name: string; isError: boolean; summary: string }
  | { kind: "plan"; conversationId: string; planId: string; status: PlanStatus }
  | { kind: "error"; conversationId: string; message: string }
  | { kind: "done"; conversationId: string; stop: "end_turn" | "plan_proposed" | "max_tokens" | "refusal" | "cancelled" | "error" | "limit" };

export type CopilotServerMessage =
  | { type: "copilot"; event: CopilotEvent }
  | { type: "conversation"; conversation: CopilotConversationSummary; messages: CopilotDisplayMessage[] }
  | { type: "conversations"; conversations: CopilotConversationSummary[] }
  | { type: "plan"; plan: Plan }
  | { type: "plans"; plans: Plan[] };

export type CopilotClientMessage =
  | { type: "copilotSend"; conversationId: string | undefined; text: string }
  | { type: "copilotCancel"; conversationId: string }
  | { type: "copilotNew" }
  | { type: "copilotOpen"; conversationId: string }
  | { type: "copilotList" }
  | { type: "plansList" }
  /** `confirmFirst`: the Run press also answers step 1's question (its prompt is shown next to Run). */
  | { type: "planApprove"; id: string; confirmFirst?: boolean }
  | { type: "planDecline"; id: string }
  | { type: "planContinue"; id: string; /** after a restart cut a step short: skip it instead of running it again */ skip?: boolean | undefined }
  | { type: "planStop" }
  /** End a plan at a confirm prompt without touching the machine (else behaves like stop). */
  | { type: "planCancel"; id: string }
  /** Build a built-in probing routine as a plan and propose it (source "ui"). */
  | { type: "routineSubmit"; routine: RoutineRequest };

export type RoutineRequest =
  | { routine: "probeZ"; opts: { x?: number; y?: number; rapidDown?: number; maxDepth: number; feed?: number; zeroWcs?: string; clearanceZ?: number } }
  | { routine: "stockLength"; opts: { x?: number; y?: number; rapidDown?: number; maxDepth: number; feed?: number; referenceZ: number; clearanceZ?: number } }
  | { routine: "cornerXY"; opts: { cornerX: number; cornerY: number; topZ: number; depth?: number; standoff?: number; maxTravel?: number; feed?: number; tipRadius?: number; clearanceZ?: number } };
