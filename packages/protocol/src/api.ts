/**
 * Browser <-> server WebSocket contract (`/ws`). JSON messages.
 */
import type { ConnectionState, Diagnose, DiscoveryInfo, FileEntry, JogAxis, MachineIdentity, MachineStatus } from "makera-z1";
import type { ApprovalMode, Plan, PlanStatus, SafetyConfig } from "./plan.js";
import type { CuttingTool, GcodeTool } from "./cuttingTools.js";
import type { ProjectClientMessage, ProjectServerMessage, ReadoutExplanation } from "./project.js";
import type { OnboardingClientMessage, OnboardingServerMessage } from "./onboarding.js";
import type { GoTarget } from "./moves.js";
import type { LevelingState } from "./leveling.js";



export interface ConsoleLine {
  ts: number;
  dir: "out" | "in" | "info" | "error";
  /** who sent it (for "out") */
  source: "ui" | "server" | "copilot" | "mcp" | undefined;
  text: string;
}


/** Summary computed from the G-code interpreter (absent if analysis failed). */
export interface FileStats {
  lines: number;
  /** work-coordinate bounds, mm */
  bounds: { min: { x: number; y: number; z: number }; max: { x: number; y: number; z: number } } | undefined;
  estimatedSec: number;
  /** Version of the time estimate behind estimatedSec; older stats are recomputed. Absent before version 2. */
  estimateVersion?: number | undefined;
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
  /** The file's estimated run time, for "time left". Absent when the file isn't in the library. */
  estimate?: JobEstimate | undefined;
}

/** A job's estimated run time and how it spreads over the file's lines. */
export interface JobEstimate {
  totalSec: number;
  /** [line, seconds from the start to the end of that line], ascending, from [0, 0] to [last line, totalSec]. */
  curve: [number, number][];
}

/** Seconds into the file at `line`, interpolated along a JobEstimate curve. */
export function timeAtLine(curve: readonly (readonly [number, number])[], line: number): number {
  if (curve.length === 0) return 0;
  if (line <= curve[0]![0]) return curve[0]![1];
  let lo = 0;
  let hi = curve.length - 1;
  if (line >= curve[hi]![0]) return curve[hi]![1];
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (curve[mid]![0] <= line) lo = mid;
    else hi = mid;
  }
  const [l0, t0] = curve[lo]!;
  const [l1, t1] = curve[hi]!;
  return t0 + ((t1 - t0) * (line - l0)) / (l1 - l0);
}

/**
 * Estimated seconds left in a job at the line the machine reports (status P: lines played). The
 * planner reads a few moves ahead of the cut, so this runs slightly early.
 */
export function jobSecondsLeft(estimate: JobEstimate, line: number): number {
  return Math.max(0, estimate.totalSec - timeAtLine(estimate.curve, line));
}

/**
 * Seconds left in a running job: from its estimate at the current line, else (a file not in the
 * library) from the pace so far. Undefined before there is progress to go on.
 */
export function jobTimeLeft(estimate: JobEstimate | undefined, progress: { lines: number; percent: number; elapsedSec: number } | undefined): number | undefined {
  if (!progress) return undefined;
  if (estimate) return jobSecondsLeft(estimate, progress.lines);
  return progress.percent > 0 ? (progress.elapsedSec * (100 - progress.percent)) / progress.percent : undefined;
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
  /**
   * A toast. `topic` names the condition it reports (a failed step, a paused plan): a later notify
   * with the same topic replaces it, and notifyResolved takes it down.
   */
  | { type: "notify"; level: "info" | "success" | "warning" | "error"; title: string; body: string | undefined; topic?: string }
  /** The condition behind toasts with this topic went away, or Will moved past it. */
  | { type: "notifyResolved"; topic: string }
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
  /** Someone is at this browser (visible, and touched in the last two minutes): phones wait before buzzing. */
  | { type: "presence"; active: boolean }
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

export type AiProvider = "anthropic" | "openai" | "google" | "xai" | "openrouter" | "custom";
export const AI_PROVIDERS: readonly AiProvider[] = ["anthropic", "openai", "google", "xai", "openrouter", "custom"];
/** How long the model thinks before answering. Each provider maps it to its own levels. */
export type AiEffort = "low" | "medium" | "high" | "xhigh" | "max";
export const AI_EFFORTS: readonly AiEffort[] = ["low", "medium", "high", "xhigh", "max"];
/** A model value that follows a tier: the newest model in it, resolved from the model cache. */
export const AI_TIER_PREFIX = "tier:";

/**
 * How the copilot reaches a provider: an API key, or Will's own plan through the provider's
 * official CLI (Anthropic: Claude Code, OpenAI: Codex), signed in on the server.
 */
export type AiAccess = "key" | "subscription";
export type AiSubscriptionCli = "claude" | "codex";
/** The providers that can run on a subscription, and the CLI each uses. */
export const AI_SUBSCRIPTION_CLI: Partial<Record<AiProvider, AiSubscriptionCli>> = { anthropic: "claude", openai: "codex" };
/** What the nav and status show while a provider runs on a subscription. */
export const AI_SUBSCRIPTION_LABEL: Partial<Record<AiProvider, string>> = { anthropic: "Claude subscription", openai: "ChatGPT subscription" };

/** Is the subscription CLI installed and signed in (from its own status command, cached about a minute). */
export interface AiSubscriptionStatus {
  cli: AiSubscriptionCli;
  found: boolean;
  version: string | undefined;
  /** undefined: couldn't tell (not found, or the status command failed) */
  signedIn: boolean | undefined;
  /** one line for the UI: "Signed in with a Claude Max plan", "Not signed in: run `codex login` once." */
  detail: string | undefined;
}

/** One provider's settings. Each provider keeps its own, so switching back is one click. */
export interface AiProviderSettings {
  /** Anthropic, OpenAI: "subscription" runs through the CLI. undefined: "key" */
  access?: AiAccess | undefined;
  /** a model id, or a tier ref (`tier:opus`): the newest model in that tier. "" = not chosen yet */
  model: string;
  apiKey?: string | undefined;
  /** the provider's own address when unset (custom: required) */
  baseUrl?: string | undefined;
  /** undefined: the server's environment (AI_EFFORT), else medium */
  effort?: AiEffort | undefined;
  /** longest reply, tokens. undefined: the provider default */
  maxTokens?: number | undefined;
  /** Anthropic: server-side refusal fallbacks. undefined: on */
  fallbacks?: boolean | undefined;
}

/** Stored AI settings: the active provider, and each provider's own settings. */
export interface AiSettings {
  provider: AiProvider;
  providers: Partial<Record<AiProvider, AiProviderSettings>>;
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
  /** the tier it belongs to (opus, sonnet, pro, flash, mini…); undefined: none */
  tier: string | undefined;
  /** release time, unix seconds, when the provider says */
  created: number | undefined;
}

/** A tier the model list offers to follow: "Newest Opus (now Claude Opus 5.5)". */
export interface AiTierChoice {
  tier: string;
  /** the value to store as the model: `tier:<tier>` */
  ref: string;
  /** "Opus", "Flash-Lite", "Grok fast" */
  label: string;
  /** the model it resolves to now */
  model: string | undefined;
  name: string | undefined;
}

export interface AiModelList {
  provider: AiProvider;
  models: AiModelChoice[];
  /** "provider": just asked the provider; "cache": its list as stored (`fetchedAt`); "builtin": the models this version knows */
  source: "provider" | "cache" | "builtin";
  /** why the provider couldn't be asked */
  error: string | undefined;
  /** when the provider's list was fetched (ms) */
  fetchedAt?: number | undefined;
  /** tiers to follow, newest model of each; empty for providers without tiers (OpenRouter, custom) */
  tiers?: AiTierChoice[] | undefined;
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

/** One provider's settings as the browser sees them (no key). */
export interface AiProviderPublic {
  /** has stored settings, or a key in the server's environment */
  configured: boolean;
  hasKey: boolean;
  keySource: AiKeySource;
  envKey: string | undefined;
  /** an id or a tier ref; the provider's default when nothing is stored */
  model: string;
  resolvedModel: string | undefined;
  effort: AiEffort | undefined;
  baseUrl: string | undefined;
  maxTokens: number | undefined;
  /** Anthropic: refusal fallbacks (stored, else the default) */
  fallbacks: boolean;
  /** "key" unless a provider that can (Anthropic, OpenAI) is set to its subscription */
  access: AiAccess;
  /** Anthropic, OpenAI: the CLI's status; undefined for the others, or before the first check */
  subscription: AiSubscriptionStatus | undefined;
}

/** Settings as sent to the browser: secrets and hashes are replaced by booleans. */
export interface PublicSettings {
  safety: SafetyConfig;
  approvalMode: ApprovalMode;
  ai: {
    provider: AiProvider;
    /** the active provider's model: an id or a tier ref (`tier:opus`) */
    model: string;
    /** the model id it runs with (a tier ref resolved through the model cache) */
    resolvedModel: string | undefined;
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
    /** the active provider's access; "subscription": no key needed (label: AI_SUBSCRIPTION_LABEL) */
    access: AiAccess;
    /** every provider's own settings, active or not */
    providers: Record<AiProvider, AiProviderPublic>;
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

/**
 * Body for `PUT /api/settings/ai`: one provider's settings. Only that provider's entry changes;
 * the others keep theirs. `apiKey`: omit to keep the stored key, "" to clear it.
 */
export interface AiSettingsInput {
  provider: AiProvider;
  /** omit to keep (or the provider's default) */
  model?: string | undefined;
  /** omit to keep; "" or null to use the provider's own address */
  baseUrl?: string | null | undefined;
  apiKey?: string | undefined;
  /** omit to keep. "subscription": Anthropic and OpenAI only */
  access?: AiAccess | undefined;
  /** omit to keep; null to go back to the default */
  effort?: AiEffort | null | undefined;
  fallbacks?: boolean | undefined;
  /** omit to keep; null for the provider default */
  maxTokens?: number | null | undefined;
  /** false: store this provider's settings without switching to it. Default true. */
  activate?: boolean | undefined;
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
  /** For role "user": photos sent with the message (GET /api/copilot/images/:id). */
  images?: string[] | undefined;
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
  /** `images`: ids from POST /api/copilot/images; `text` may then be empty. */
  | { type: "copilotSend"; conversationId: string | undefined; text: string; images?: string[] | undefined }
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
  /** A probing routine from the Probe panel. `start`: pressing the button was Will's approval, so it runs at once. */
  | { type: "routineSubmit"; routine: RoutineRequest; start?: boolean }
  /** Will's answer to a copilot command waiting in the Now bar. */
  | { type: "codeAnswer"; id: string; run: boolean };

export type RoutineRequest =
  | { routine: "probeZ"; opts: { x?: number; y?: number; rapidDown?: number; maxDepth: number; feed?: number; zeroWcs?: string; clearanceZ?: number; fromHere?: boolean } }
  | { routine: "stockLength"; opts: { x?: number; y?: number; rapidDown?: number; maxDepth: number; feed?: number; referenceZ: number; clearanceZ?: number; fromHere?: boolean } }
  | { routine: "cornerXY"; opts: { cornerX: number; cornerY: number; topZ: number; depth?: number; standoff?: number; maxTravel?: number; feed?: number; tipRadius?: number; clearanceZ?: number } };
