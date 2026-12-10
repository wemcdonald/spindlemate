/**
 * Browser <-> server WebSocket contract (`/ws`). JSON messages.
 */
import type { Diagnose, DiscoveryInfo, FileEntry, MachineStatus } from "./status.js";
import type { ApprovalMode, Plan, PlanStatus, SafetyConfig } from "./plan.js";
import type { CuttingTool, GcodeTool } from "./cuttingTools.js";
import type { ProjectClientMessage, ProjectServerMessage, ReadoutExplanation } from "./project.js";
import type { OnboardingClientMessage, OnboardingServerMessage } from "./onboarding.js";
import type { GoTarget } from "./moves.js";
import type { LevelingState } from "./leveling.js";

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
  /** Tools the file's header names (number, size, type), for the inventory check. Absent on files analysed before this existed. */
  headerTools?: GcodeTool[] | undefined;
  /**
   * Z moves before the file has moved over the work, at its start and after each M6 (the Z1 leaves
   * the head over the tool setter after a tool change). Absent on files analysed before this existed.
   */
  entryPlunges?: { line: number; text: string; afterToolChange: boolean }[] | undefined;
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
  /** An agent loaded this library file in the job strip (jobFiles.ts load_job / run_prepare). */
  | { type: "loadFile"; id: string; name: string }
  | { type: "job"; job: JobState }
  | { type: "notify"; level: "info" | "success" | "warning" | "error"; title: string; body: string | undefined }
  | { type: "error"; message: string }
  | { type: "settings"; settings: PublicSettings }
  /** The whole cutting-tool inventory, on connect and after every change. */
  | { type: "cuttingTools"; tools: CuttingTool[] }
  /** Auto-leveling: compensation on/off and the last grid probed. */
  | { type: "leveling"; state: LevelingState }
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
/** How long the model thinks before answering (Anthropic). */
export type AiEffort = "low" | "medium" | "high" | "xhigh" | "max";
export const AI_EFFORTS: readonly AiEffort[] = ["low", "medium", "high", "xhigh", "max"];

export interface AiSettings {
  provider: AiProvider;
  model: string;
  baseUrl: string | undefined;
  apiKey: string | undefined;
  /** undefined: the server's environment (AI_EFFORT), else medium */
  effort?: AiEffort | undefined;
  /** Anthropic: server-side refusal fallbacks. undefined: on */
  fallbacks?: boolean | undefined;
  /** longest reply, tokens. undefined: the provider default */
  maxTokens?: number | undefined;
}

/** Where the copilot's API key comes from: stored in Settings, the server's environment, or nowhere found. */
export type AiKeySource = "stored" | "env" | "none";

/** One model the provider offers (`GET /api/ai/models`). */
export interface AiModelChoice {
  id: string;
  /** "Claude Opus 5.5" */
  name: string;
  /** model family as the provider reports it (opus, sonnet, haiku, fable…) */
  line: string | undefined;
  /** one line on when to pick it, for the families we know */
  note: string | undefined;
  /** the newest of its family: shown before "Show all" */
  featured: boolean;
  /** thinking levels it supports; undefined when the provider doesn't say */
  efforts: AiEffort[] | undefined;
}

export interface AiModelList {
  provider: AiProvider;
  models: AiModelChoice[];
  /** "provider": asked the provider; "builtin": the models this version knows (the provider couldn't be asked) */
  source: "provider" | "builtin";
  /** why the provider couldn't be asked */
  error: string | undefined;
}

/** `POST /api/ai/test` */
export interface AiTestResult {
  ok: boolean;
  model: string;
  ms: number;
  /** what the model answered */
  reply: string | undefined;
  error: string | undefined;
}

/** The stream size lives in the Z1's config.txt (see machineConfig.ts), not here. */
export interface CameraSettings {
  source: "z1";
}

/** Settings as sent to the browser: secrets and hashes are replaced by booleans. */
export interface PublicSettings {
  safety: SafetyConfig;
  approvalMode: ApprovalMode;
  ai: {
    provider: AiProvider;
    model: string;
    baseUrl: string | undefined;
    hasApiKey: boolean;
    /** where the key in use comes from (the key itself never leaves the server) */
    keySource: AiKeySource;
    /** the environment variable holding it, when keySource is "env" */
    envKey: string | undefined;
    /** stored value; undefined = the server default (`effortDefault`) */
    effort: AiEffort | undefined;
    effortDefault: AiEffort;
    fallbacks: boolean;
    maxTokens: number | undefined;
  };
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
  /** The copilot and MCP agents mark run steps done or skipped themselves; false: they ask in the Now bar. */
  aiMarksSteps: boolean;
  /** Plan cards and step details show their G-code expanded; false (default): collapsed behind "G-code". */
  showGcode: boolean;
  /** The copilot edits files, runs code (sandboxed to the Part's folder) and commits in the open Part's repo. */
  aiCodes: boolean;
  /** Where the copilot may push a Part's commits: nowhere (Will pushes), the controller branch, or also fast-forward the Part's upstream branch (main). Never forced. */
  codePush: CodePush;
  /** Code the copilot runs can reach the network (uv/pip installs). Off: no network inside the sandbox. */
  codeNetwork: boolean;
  /** When part_run waits for Will's OK in the Now bar: never; when the command or the code it runs isn't Will's (the copilot changed it); or always. */
  codeAsk: CodeAsk;
}

export type CodePush = "off" | "controller" | "upstream";
export type CodeAsk = "never" | "changed" | "always";

/** A command the copilot wants to run in a Part, waiting for Will's OK (Settings → Safety → Copilot). */
export interface CodeRunAsk {
  id: string;
  conversationId: string;
  partId: string;
  command: string;
  /** Why it asks ("runs code the copilot changed", "not one of the usual commands"). */
  reason: string;
  /** Code files the copilot changed since Will's last commit (what the command may run). */
  changed: string[];
  createdAt: number;
  /** Declined automatically after this. */
  expiresAt: number;
}

/** Body for `PUT /api/settings/ai`. `apiKey`: omit to keep the stored key, "" to clear it. */
export interface AiSettingsInput {
  provider: AiProvider;
  model: string;
  baseUrl: string | undefined;
  apiKey?: string | undefined;
  /** omit to keep; null to go back to the default */
  effort?: AiEffort | null | undefined;
  fallbacks?: boolean | undefined;
  /** omit to keep; null for the provider default */
  maxTokens?: number | null | undefined;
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
  | { type: "plans"; plans: Plan[] }
  | { type: "codeAsks"; asks: CodeRunAsk[] };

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
  | { type: "routineSubmit"; routine: RoutineRequest }
  /** Will's answer to a copilot command waiting in the Now bar. */
  | { type: "codeAnswer"; id: string; run: boolean };

export type RoutineRequest =
  | { routine: "probeZ"; opts: { x?: number; y?: number; rapidDown?: number; maxDepth: number; feed?: number; zeroWcs?: string; clearanceZ?: number } }
  | { routine: "stockLength"; opts: { x?: number; y?: number; rapidDown?: number; maxDepth: number; feed?: number; referenceZ: number; clearanceZ?: number } }
  | { routine: "cornerXY"; opts: { cornerX: number; cornerY: number; topZ: number; depth?: number; standoff?: number; maxTravel?: number; feed?: number; tipRadius?: number; clearanceZ?: number } };
