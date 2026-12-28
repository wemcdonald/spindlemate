import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { glossaryPrompt, type ApprovalMode, type CopilotDisplayMessage, type CopilotEvent, type JobState, type LibraryFile, type Plan, type PlanInput, type PlanSource } from "@spindlemate/protocol";
import type { Store } from "../store.js";
import type { SubmitOptions } from "../plans.js";
import { ConversationStore, summaryOf, type Conversation } from "./conversations.js";
import type { ImageInput } from "./images.js";
import { ProviderError, type NativeMessage, type Provider, type ToolCall, type ToolResult } from "./provider.js";
import { diagnoseView, planInputSchema, planView, queryEvents, readToolByName, readTools, resultText, specOf, statusView, toPlanInput, type ToolDeps, type ToolOutcome, type ToolSpec } from "./tools.js";
import { z } from "zod";

export const SYSTEM_PROMPT_VERSION = "v2";

/** The versioned system prompt, read once at startup. */
export function loadSystemPrompt(version = SYSTEM_PROMPT_VERSION): string {
  const text = readFileSync(new URL(`./prompts/system-${version}.md`, import.meta.url), "utf8");
  // the same names the UI shows (protocol glossary), so the copilot and the screen agree
  return `${text.trimEnd()}

# Codes and their human names

Use these names first and the code in parentheses after them.

${glossaryPrompt()}
`;
}

/** The PlanService surface the copilot uses. */
export interface CopilotPlans {
  submit(input: PlanInput, source: PlanSource, opts?: SubmitOptions): Promise<Plan>;
  get(id: string): Plan | undefined;
  list(limit?: number): Plan[];
  readonly active: Plan | undefined;
  on(event: "plan", fn: (p: Plan) => void): unknown;
}

export interface CopilotDeps {
  store: Store;
  plans: CopilotPlans;
  tools: ToolDeps;
  provider: () => Provider;
  approvalMode: () => ApprovalMode;
  systemPrompt?: string;
  /** File the copilot should treat as loaded/previewed (defaults: job's file, else newest library file). */
  currentFile?: () => LibraryFile | undefined;
  /** Model calls per turn before giving up. Default 12. */
  maxIterations?: number;
  /** propose_plan rejections per turn before the model must stop and tell Will. Default 3. */
  maxRejections?: number;
  /** How many events go into the context block. Default 12. */
  contextEvents?: number;
  /** Parts/runs (projects/): per-part agents, part context, and the AI lock. */
  agent?: CopilotAgentHooks;
  /** Extra tools (projects/tools.ts), called with the conversation they run in. */
  extraTools?: CopilotTool[];
  /** Job lifecycle: when a job ends, the copilot hears about it (unless its own plan started it). */
  jobs?: { on(event: "job", fn: (j: JobState) => void): unknown };
  /** Live machine state, for the job-ended message. */
  machineState?: () => string | undefined;
  /** One line about Will's cutting-tool inventory for the context block ("11 tools (2 out)"). */
  cuttingTools?: () => string;
}

/** Hooks the projects module uses to make the copilot a per-Part agent. */
export interface CopilotAgentHooks {
  /** Conversation to continue when the UI sends without one (the open part's agent). */
  current(): string | undefined;
  /** A conversation was created (tag it with the open part). */
  created(conversationId: string): void;
  /**
   * Extra system text for this conversation (the part brief); undefined = none. The copilot keeps the
   * text from the first turn in the system prompt and sends later versions in the user turn.
   */
  system(conversationId: string): string | undefined;
  /** Volatile extra context for this turn (run, traveler, facts); undefined = none. */
  context(conversationId: string): Promise<string | undefined>;
  /** AI lock: undefined when this conversation's agent may propose a plan, else the refusal message. */
  beforePropose(conversationId: string): string | undefined;
}

export interface CopilotTool {
  name: string;
  description: string;
  schema: z.ZodType;
  call(input: unknown, ctx: { conversationId: string }): Promise<ToolOutcome>;
}

export interface CopilotEvents {
  copilot: [CopilotEvent];
}

export const PROPOSE_PLAN_DESCRIPTION =
  "Propose a plan of machine steps for Will to approve. The server classifies every step; blocked plans come back as an error with reasons. When it succeeds, stop and wait: the outcome arrives as a later message.";

const proposePlanSpec: ToolSpec = specOf({ name: "propose_plan", description: PROPOSE_PLAN_DESCRIPTION, schema: planInputSchema });

const OUTCOME_STATUSES = new Set<Plan["status"]>(["done", "failed", "aborted"]);

type DoneStop = Extract<CopilotEvent, { kind: "done" }>["stop"];

/** Per turn: plan rejections so far, whether a plan went to Will, tool calls a CLI made. */
interface TurnState {
  rejections: number;
  proposed: boolean;
  cliCalls: number;
}

/**
 * The in-app copilot: persisted conversations, a provider-agnostic tool loop over the read tools
 * plus propose_plan, and automatic plan-outcome feedback.
 */
export class Copilot extends EventEmitter<CopilotEvents> {
  readonly conversations: ConversationStore;
  private system: string;
  private chains = new Map<string, Promise<void>>();
  private controllers = new Map<string, AbortController>();
  private fed = new Set<string>();
  /** Per conversation: the last machine snapshot sent, so the next turn sends only what changed. */
  private sent = new Map<string, { parts: Map<string, string>; eventId: number; extra: string | undefined }>();
  /** Per conversation: how many earlier thinking blocks the API last left out (logged when it grows). */
  private dropped = new Map<string, number>();

  constructor(private deps: CopilotDeps) {
    super();
    this.conversations = new ConversationStore(deps.store.db);
    this.system = deps.systemPrompt ?? loadSystemPrompt();
    deps.plans.on("plan", (p) => this.onPlan(p));
    deps.jobs?.on("job", (j) => this.onJob(j));
  }

  get tools(): ToolSpec[] {
    return [...readTools.map(specOf), ...(this.deps.extraTools ?? []).map(specOf), proposePlanSpec];
  }

  /** Start an empty conversation on the current provider. */
  newConversation(): Conversation {
    const c = this.conversations.create(this.deps.provider().id, "New conversation");
    this.deps.agent?.created(c.id);
    return c;
  }

  /**
   * Send Will's message. Starts a new conversation when `conversationId` is undefined or the
   * provider changed since it began. `imageIds` are photos uploaded before (addImage); `text` may
   * then be empty. Resolves with the conversation id once the reply is done.
   */
  async send(conversationId: string | undefined, text: string, imageIds: readonly string[] = []): Promise<string> {
    const images = imageIds.map((id) => this.conversations.imageInput(id));
    const title = text || "Photo";
    const providerId = this.deps.provider().id;
    if (!conversationId) {
      const cur = this.deps.agent?.current();
      if (cur && this.conversations.get(cur)) conversationId = cur;
    }
    let conv = conversationId ? this.conversations.get(conversationId) : undefined;
    if (conversationId && !conv) throw new Error(`No conversation ${conversationId}`);
    if (conv && conv.provider !== providerId) {
      const old = conv;
      conv = this.conversations.create(providerId, title);
      this.deps.agent?.created(conv.id);
      this.display(conv, { role: "event", text: `The AI provider changed (${old.provider} to ${providerId}), so this is a new conversation.` });
    }
    if (!conv) {
      conv = this.conversations.create(providerId, title);
      this.deps.agent?.created(conv.id);
    } else if (conv.history.length === 0 && conv.title === "New conversation") this.conversations.rename(conv, title);
    const c = conv;
    await this.enqueue(c.id, () => this.runTurn(c, text, { role: "user", text, ...(imageIds.length ? { images: [...imageIds] } : {}) }, images));
    return c.id;
  }

  /** Abort the in-flight reply (queued turns still run). */
  cancel(conversationId: string): void {
    this.controllers.get(conversationId)?.abort();
  }

  /** Abort every in-flight reply (Will set everything aside). Returns the conversations stopped. */
  cancelAll(): string[] {
    const ids = [...this.controllers.keys()];
    for (const id of ids) this.controllers.get(id)?.abort();
    return ids;
  }

  isBusy(conversationId: string): boolean {
    return this.chains.has(conversationId);
  }

  /** Conversations with a queued or running turn. */
  get busyCount(): number {
    return this.chains.size;
  }

  /** Resolves when the conversation has no queued or running turn (tests, shutdown). */
  async idle(conversationId: string): Promise<void> {
    while (this.chains.has(conversationId)) await this.chains.get(conversationId);
  }

  // ---------- context ----------

  /**
   * Compact, volatile machine snapshot placed in the user turn (after the cached prefix).
   * History is append-only (prompt cache, preserved thinking), so every snapshot stays in the
   * conversation for good: after the first, a turn carries only what changed since the last one it
   * sent, and events only since then. A server restart starts again with a full snapshot.
   */
  async buildContext(conversationId: string | undefined): Promise<string> {
    const d = this.deps.tools;
    const prev = conversationId ? this.sent.get(conversationId) : undefined;
    const parts: string[] = [];
    const now = new Date();
    parts.push(`time: ${localTime(now)}`);
    const keyed: [string, string][] = [];
    keyed.push(["status", compact(statusView(d))]);
    const diag = diagnoseView(d.machine.lastDiagnose);
    if (diag) keyed.push(["diagnose", compact(diag)]);
    if (d.readOffsets) {
      const offsets = await withTimeout(d.readOffsets(), 1500).catch(() => undefined);
      keyed.push(["offsets", offsets ? compact(offsets) : "unavailable"]);
    }
    const probes = queryEvents(d.store, { limit: 5, type: "capture" });
    if (probes.length) keyed.push(["recent_captures", compact(probes.map((p) => ({ ts: clock(p.ts), ...(p.payload as object) })))]);
    const file = this.currentFile();
    if (file) keyed.push(["file", compact({ id: file.id, name: file.name, size: file.size, stats: file.stats })]);
    if (this.deps.cuttingTools) keyed.push(["cutting_tools", `${this.deps.cuttingTools()}; read them with cutting_tools_list`]);
    const active = d.plans.active;
    keyed.push(["active_plan", active ? compact(brief(active)) : "none"]);
    const mine = conversationId ? d.plans.list(30).find((p) => p.conversationId === conversationId) : undefined;
    if (mine && mine.id !== active?.id) keyed.push(["last_plan_in_conversation", compact(brief(mine))]);
    const same: string[] = [];
    for (const [k, v] of keyed) {
      if (prev?.parts.get(k) === v) same.push(k);
      else parts.push(`${k}: ${v}`);
    }
    if (same.length) parts.push(`unchanged since your last snapshot: ${same.join(", ")}`);
    const all = queryEvents(d.store, { limit: this.deps.contextEvents ?? 12 }).reverse();
    const events = prev ? all.filter((e) => e.id > prev.eventId) : all;
    if (events.length) {
      parts.push(prev ? "events since your last snapshot:" : "recent_events:");
      for (const e of events) parts.push(`- ${clock(e.ts)} ${e.source} ${e.type} ${truncate(compact(e.payload), 160)}`);
    } else if (prev) parts.push("events since your last snapshot: none");
    const extra = conversationId ? await this.deps.agent?.context(conversationId).catch((e: unknown) => `part_context_error: ${String(e)}`) : undefined;
    const extraSame = extra !== undefined && prev?.extra === extra;
    if (conversationId) {
      const lastId = all.at(-1)?.id ?? 0;
      this.sent.set(conversationId, { parts: new Map(keyed), eventId: Math.max(lastId, prev?.eventId ?? 0), extra });
    }
    const tail = extra === undefined ? "" : extraSame ? "\n<part_context>unchanged since your last snapshot</part_context>" : `\n${extra}`;
    return `<machine_context>\n${parts.join("\n")}\n</machine_context>${tail}`;
  }

  private currentFile(): LibraryFile | undefined {
    if (this.deps.currentFile) return this.deps.currentFile();
    const job = this.deps.tools.job?.();
    const files = this.deps.tools.library.list();
    return (job?.libraryId ? files.find((f) => f.id === job.libraryId) : undefined) ?? files[0];
  }

  // ---------- turn loop ----------

  private enqueue(id: string, fn: () => Promise<void>): Promise<void> {
    const prev = this.chains.get(id) ?? Promise.resolve();
    const next = prev.then(fn, fn).finally(() => {
      if (this.chains.get(id) === next) this.chains.delete(id);
    });
    this.chains.set(id, next);
    return next;
  }

  private async runTurn(conv: Conversation, text: string, shown: { role: CopilotDisplayMessage["role"]; text: string; planId?: string; images?: string[] }, images: readonly ImageInput[] = []): Promise<void> {
    const ac = new AbortController();
    this.controllers.set(conv.id, ac);
    this.emitEvent({ kind: "started", conversationId: conv.id });
    let stop: DoneStop = "end_turn";
    /** Take the photos back out of the history, if the provider refused them before it answered. */
    let withdraw: (() => boolean) | undefined;
    try {
      const provider = this.deps.provider();
      this.display(conv, shown);
      if (provider.id !== conv.provider) {
        throw new ProviderError(`The AI provider changed to ${provider.id}; start a new conversation to continue.`, false);
      }
      const context = await this.buildContext(conv.id);
      const brief = this.briefFor(conv.id);
      const full = brief.update ? `${context}\n${brief.update}` : context;
      this.conversations.appendNative(conv, provider.userMessage(text, full, images));
      const mine = conv.history.at(-1);
      withdraw = () => {
        if (images.length === 0 || conv.history.at(-1) !== mine) return false;
        const [plain] = provider.userMessage([text, `(Will attached ${images.length === 1 ? "a photo" : `${images.length} photos`} here, but the AI provider refused the message, so you can't see it.)`].filter(Boolean).join("\n\n"), full);
        this.conversations.replaceLastNative(conv, plain);
        return true;
      };
      if (brief.update) this.conversations.setToldBrief(conv.id, brief.current);
      stop = await this.loop(conv, provider, ac.signal, brief.pinned ? `${this.system}\n\n${brief.pinned}` : this.system);
    } catch (e) {
      if (ac.signal.aborted || (e instanceof ProviderError && e.message === "Cancelled")) stop = "cancelled";
      else {
        stop = "error";
        let message = e instanceof Error ? e.message : String(e);
        // Kept, a refused photo would fail every later message too.
        if (e instanceof ProviderError && e.rejected && withdraw?.()) message += `\n${images.length === 1 ? "The photo was" : "The photos were"} left out of the conversation, so you can carry on without ${images.length === 1 ? "it" : "them"}.`;
        this.display(conv, { role: "error", text: message });
        this.emitEvent({ kind: "error", conversationId: conv.id, message });
      }
    } finally {
      this.controllers.delete(conv.id);
      this.emitEvent({ kind: "done", conversationId: conv.id, stop });
    }
  }

  /**
   * The Part's brief and decisions are files the copilot and Will edit while they talk. The system
   * prompt must not follow them: the API ties each thinking block to the exact prompt it was made
   * with (and the prompt cache starts over). So the prompt keeps the text the conversation began
   * with, and an edit goes into the next user turn.
   */
  private briefFor(conversationId: string): { pinned: string; current: string; update: string | undefined } {
    const now = this.deps.agent?.system(conversationId);
    const { pinned, told } = this.conversations.brief(conversationId, now ?? "");
    const current = now ?? told; // the Part is gone: nothing new to say about it
    const update = current === told ? undefined : `<part_brief>\nThe Part's brief or decisions changed. This version replaces the "Open part" section of your instructions.\n\n${current}\n</part_brief>`;
    return { pinned, current, update };
  }

  private async loop(conv: Conversation, provider: Provider, signal: AbortSignal, system: string): Promise<DoneStop> {
    // Work in a Part's code (read, edit, run, fix) takes many steps; 12 cut real work off mid-way.
    const maxIter = this.deps.maxIterations ?? 30;
    const turnState: TurnState = { rejections: 0, proposed: false, cliCalls: 0 };
    for (let iter = 0; ; iter++) {
      if (signal.aborted) return "cancelled";
      if (iter >= maxIter) {
        const message = `Stopped after ${maxIter} model calls in one turn. Say "keep going" to let it continue.`;
        this.display(conv, { role: "error", text: message });
        this.emitEvent({ kind: "error", conversationId: conv.id, message });
        return "limit";
      }
      // Text streamed since the last chat message. A subscription CLI calls tools mid-turn: the
      // text before each call becomes its own message, so the chat keeps the order it happened in.
      let pending = "";
      let flushed = false;
      const res = await provider.turn({
        system,
        tools: this.tools,
        history: conv.history,
        signal,
        conversationId: conv.id,
        onText: (t) => {
          pending += t;
          this.emitEvent({ kind: "delta", conversationId: conv.id, text: t });
        },
        callTool: async (name, input) => {
          if (signal.aborted) return { content: "Cancelled.", isError: true };
          if (pending.trim()) this.display(conv, { role: "assistant", text: pending.trim() });
          pending = "";
          flushed = true;
          const max = maxIter * 4;
          if (++turnState.cliCalls > max) return { content: `Tool limit reached: ${max} tool calls in one turn. Stop and tell Will where things stand.`, isError: true };
          return this.runCall(conv, { id: randomUUID(), name, input }, turnState);
        },
      });
      if (res.compacted) {
        // The summary replaced the snapshots the next "unchanged since" would point at.
        this.sent.delete(conv.id);
        // Same for a changed brief: the prompt still has the first version, so send the new one again.
        this.conversations.setToldBrief(conv.id, this.conversations.brief(conv.id, "").pinned);
        this.display(conv, { role: "tool", text: "Earlier conversation summarized to make room (server-side compaction).", toolName: "compaction" });
      }
      const dropped = res.droppedThinking ?? 0;
      if (dropped > (this.dropped.get(conv.id) ?? 0)) this.deps.store.log("copilot", "thinking_dropped", { conversation: conv.id, blocks: dropped });
      this.dropped.set(conv.id, dropped);
      const shownText = flushed ? pending : res.text;
      if (shownText.trim()) this.display(conv, { role: "assistant", text: flushed ? shownText.trim() : shownText });

      if (res.stop === "max_tokens" || res.stop === "refusal") {
        // Never run tools from a cut-off or refused reply; close any tool calls so history stays valid.
        const closing = res.toolCalls.map((c): ToolResult => ({ id: c.id, content: "Not run: the reply was cut off.", isError: true }));
        this.conversations.appendNative(conv, [...res.assistant, ...(closing.length ? provider.toolResults(closing) : [])]);
        const message = res.stopDetail ?? (res.stop === "refusal" ? "The model declined to answer." : "The reply hit the token limit.");
        this.display(conv, { role: "error", text: message });
        this.emitEvent({ kind: "error", conversationId: conv.id, message });
        return res.stop;
      }
      if (res.toolCalls.length === 0) {
        this.conversations.appendNative(conv, res.assistant);
        // a subscription CLI proposed its plan inside the turn
        return turnState.proposed ? "plan_proposed" : "end_turn";
      }

      const results: ToolResult[] = [];
      for (const call of res.toolCalls) results.push(await this.runCall(conv, call, turnState));
      // Assistant content (thinking blocks included) and its tool results go in together, unchanged.
      this.conversations.appendNative(conv, [...res.assistant, ...provider.toolResults(results)]);
      if (turnState.proposed) return "plan_proposed";
    }
  }

  /** One tool call, from the copilot's own loop or a subscription CLI (MCP): its chat events, the call, its result. */
  private async runCall(conv: Conversation, call: ToolCall, state: TurnState): Promise<ToolResult> {
    this.emitEvent({ kind: "toolCall", conversationId: conv.id, id: call.id, name: call.name, input: call.input });
    const r = call.name === "propose_plan" ? await this.proposePlan(conv, call, state, state.proposed) : await this.readTool(call, conv.id);
    if (r.proposed) state.proposed = true;
    const summary = truncate(r.result.content, 300);
    this.emitEvent({ kind: "toolResult", conversationId: conv.id, id: call.id, name: call.name, isError: r.result.isError, summary });
    if (call.name !== "propose_plan") this.display(conv, { role: "tool", text: `${call.name}${r.result.isError ? " failed" : ""}: ${truncate(r.result.content, 200)}`, toolName: call.name });
    return r.result;
  }

  private async readTool(call: ToolCall, conversationId: string): Promise<{ result: ToolResult; proposed: boolean }> {
    const extra = this.deps.extraTools?.find((t) => t.name === call.name);
    if (extra) {
      const out = await extra.call(call.input, { conversationId });
      return { result: out.ok ? { id: call.id, content: resultText(out.result), isError: false } : { id: call.id, content: out.error, isError: true }, proposed: false };
    }
    const tool = readToolByName.get(call.name);
    if (!tool) return { result: { id: call.id, content: `Unknown tool ${call.name}`, isError: true }, proposed: false };
    const out = await tool.call(this.deps.tools, call.input);
    return { result: out.ok ? { id: call.id, content: resultText(out.result), isError: false } : { id: call.id, content: out.error, isError: true }, proposed: false };
  }

  private async proposePlan(conv: Conversation, call: ToolCall, state: { rejections: number }, alreadyProposed: boolean): Promise<{ result: ToolResult; proposed: boolean }> {
    const err = (content: string) => ({ result: { id: call.id, content, isError: true }, proposed: false });
    const max = this.deps.maxRejections ?? 3;
    if (alreadyProposed) return err("Only one plan per turn. The first plan is already with Will.");
    if (state.rejections >= max) return err(`Plan limit reached: ${max} plans were rejected this turn. Stop proposing and tell Will what is blocking it.`);
    const parsed = planInputSchema.safeParse(call.input);
    if (!parsed.success) return err(`Invalid plan input: ${z.prettifyError(parsed.error)}`);
    const refusal = this.deps.agent?.beforePropose(conv.id);
    if (refusal) return err(refusal);
    const preApproved = this.chainApproved(conv.id);
    const plan = await this.deps.plans.submit(toPlanInput(parsed.data), "copilot", { conversationId: conv.id, preApproved });
    if (plan.status === "rejected") {
      state.rejections++;
      const left = max - state.rejections;
      const tail = left > 0 ? `Fix the plan and propose again (${left} attempt${left === 1 ? "" : "s"} left this turn).` : "That was the last attempt this turn. Stop and tell Will what is blocking it.";
      this.display(conv, { role: "tool", text: `Plan rejected by the safety check: ${plan.message ?? ""}`, toolName: "propose_plan", planId: plan.id });
      return err(`Plan rejected by the safety classifier:\n${plan.message ?? "(no reason given)"}\n${tail}`);
    }
    this.display(conv, { role: "plan", text: plan.title, planId: plan.id });
    this.emitEvent({ kind: "plan", conversationId: conv.id, planId: plan.id, status: plan.status });
    const rep = plan.repeat;
    const repeatNote = !rep ? "" : rep.verified ? ` Verified repeat of ${rep.of} (${rep.cleanRuns} clean run${rep.cleanRuns === 1 ? "" : "s"} before; steps ${rep.trusted.map((i) => i + 1).join(", ") || "none"} skip their confirm${rep.autoStarted ? "; started without approval as Will asked" : ""}).` : ` Not accepted as a repeat of ${rep.of}: ${rep.reason}. Every confirm applies.`;
    const content =
      plan.status === "running"
        ? `Plan ${plan.id} is running${rep?.verified && rep.autoStarted ? "" : " (approved as a follow-up in chain mode)"}; you will receive its outcome.${repeatNote}`
        : `Plan ${plan.id} shown to Will for approval; you will receive its outcome.${repeatNote}`;
    return { result: { id: call.id, content, isError: false }, proposed: true };
  }

  /** plan_and_chain: the previous plan in this conversation was approved by Will and finished done. */
  private chainApproved(conversationId: string): boolean {
    if (this.deps.approvalMode() !== "plan_and_chain") return false;
    const prev = this.deps.plans.list(50).find((p) => p.conversationId === conversationId);
    return prev?.status === "done";
  }

  // ---------- plan outcomes ----------

  private onPlan(p: Plan): void {
    if (!p.conversationId) return;
    const conv = this.conversations.get(p.conversationId);
    if (!conv) return;
    this.emitEvent({ kind: "plan", conversationId: conv.id, planId: p.id, status: p.status });
    let key: string | undefined;
    if (OUTCOME_STATUSES.has(p.status)) key = `${p.id}:${p.status}`;
    else if (p.status === "paused" && p.pause && p.pause.kind !== "confirm") key = `${p.id}:paused:${p.pause.kind}:${p.pause.step}:${p.updatedAt}`;
    if (!key || this.fed.has(key)) return;
    this.fed.add(key);
    const text = describeOutcome(p);
    const shown = `Plan "${p.title}" ${p.status === "paused" ? `paused (${p.pause?.kind ?? ""})` : p.status}.`;
    void this.enqueue(conv.id, () => this.runTurn(conv, text, { role: "event", text: shown, planId: p.id }));
  }

  // ---------- job outcomes ----------

  private jobPhase: JobState["phase"] = "idle";
  /** The running job was started while a copilot plan ran: that plan's outcome reports it. */
  private jobOwnedByPlan = false;

  /**
   * A job that ends (done, failed, aborted) is told to the copilot, concisely, so it can react:
   * read the results, explain an alarm, suggest the next step. Jobs a copilot plan started are
   * reported by the plan's outcome instead. Goes to the conversation on Will's screen.
   */
  private onJob(j: JobState): void {
    const prev = this.jobPhase;
    this.jobPhase = j.phase;
    const active = (p: JobState["phase"]) => p === "uploading" || p === "starting" || p === "running" || p === "paused" || p === "toolchange";
    if (active(j.phase) && !active(prev)) this.jobOwnedByPlan = this.deps.plans.active?.conversationId !== undefined;
    if (!active(prev) || (j.phase !== "done" && j.phase !== "failed" && j.phase !== "aborted")) return;
    if (this.jobOwnedByPlan) return;
    const convId = this.deps.agent?.current() ?? this.conversations.list(1)[0]?.id;
    const conv = convId ? this.conversations.get(convId) : undefined;
    if (!conv) return;
    const key = `job:${j.startedAt ?? 0}:${j.phase}`;
    if (this.fed.has(key)) return;
    this.fed.add(key);
    const name = j.path?.split("/").pop() ?? "The job";
    const verb = j.phase === "done" ? "finished" : j.phase === "failed" ? "failed" : "was aborted";
    const secs = j.startedAt !== undefined && j.endedAt !== undefined ? Math.round((j.endedAt - j.startedAt) / 1000) : undefined;
    const took = secs === undefined ? "" : ` after ${secs >= 60 ? `${Math.floor(secs / 60)} min ${secs % 60} s` : `${secs} s`}`;
    const machine = this.deps.machineState?.();
    const text = [
      `[Job ended] ${name} ${verb}${took}${j.message ? ` (${j.message})` : ""}.${machine ? ` Machine: ${machine}.` : ""}`,
      "Read what you need (read_machine, get_offsets, get_probe_results, get_events) and tell Will in a sentence or two what it means or what's next. If nothing needs doing, say so in one line.",
    ].join("\n");
    void this.enqueue(conv.id, () => this.runTurn(conv, text, { role: "event", text: `${name} ${verb}${took}.` }));
  }

  // ---------- helpers ----------

  private display(conv: Conversation, m: { role: CopilotDisplayMessage["role"]; text: string; toolName?: string; planId?: string; images?: string[] }): void {
    const msg: CopilotDisplayMessage = { id: randomUUID(), ts: Date.now(), role: m.role, text: m.text, toolName: m.toolName, planId: m.planId, ...(m.images ? { images: m.images } : {}) };
    this.conversations.appendDisplay(conv, msg);
    this.emitEvent({ kind: "message", conversationId: conv.id, message: msg });
  }

  private emitEvent(e: CopilotEvent): void {
    this.emit("copilot", e);
  }

  summary(id: string) {
    const c = this.conversations.get(id);
    return c ? { conversation: summaryOf(c), messages: c.display } : undefined;
  }
}

/** The plan-outcome message fed back to the model. */
export function describeOutcome(p: Plan): string {
  const v = planView(p, { outputLines: 8 });
  const lines = [`[Plan outcome] Plan ${p.id} "${p.title}" is ${p.status}.`];
  if (p.message) lines.push(`Reason: ${p.message}`);
  if (p.status === "paused" && p.pause) lines.push(`Paused at step ${p.pause.step + 1} (${p.pause.kind}): ${"message" in p.pause ? p.pause.message : p.pause.prompt}. Will can continue or stop it from the UI.`);
  if (Object.keys(p.results).length) lines.push(`Captured: ${compact(p.results)}`);
  lines.push("Steps:");
  for (const s of v.steps) {
    const extra = [s.captured ? `captured ${compact(s.captured)}` : "", s.error ? `error: ${s.error}` : "", s.output.length ? `output: ${s.output.join(" | ")}` : ""].filter(Boolean).join("; ");
    lines.push(`${s.index + 1}. [${s.status}] ${s.description}${extra ? ` — ${extra}` : ""}`);
  }
  lines.push("Report the result to Will in plain words, then suggest the next step if there is one.");
  return lines.join("\n");
}

function brief(p: Plan) {
  return { id: p.id, title: p.title, source: p.source, status: p.status, step: p.current, pause: p.pause, message: p.message, results: p.results };
}

function compact(v: unknown): string {
  return JSON.stringify(v, (_k, val: unknown) => (typeof val === "number" && !Number.isInteger(val) ? Math.round(val * 1000) / 1000 : val));
}

function truncate(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n)}…` : s;
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("timeout")), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(t);
        reject(e instanceof Error ? e : new Error(String(e)));
      },
    );
  });
}

export type { NativeMessage };

/** Server-local wall time with its UTC offset ("2026-12-03 14:05:09 PST, UTC-08:00"): the copilot dates facts in Will's day, not UTC's. */
export function localTime(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const off = -d.getTimezoneOffset();
  const zone = new Intl.DateTimeFormat("en-US", { timeZoneName: "short" }).formatToParts(d).find((p) => p.type === "timeZoneName")?.value;
  const sign = off >= 0 ? "+" : "-";
  const utc = `UTC${sign}${pad(Math.floor(Math.abs(off) / 60))}:${pad(Math.abs(off) % 60)}`;
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${clock(d.getTime())}${zone ? ` ${zone}` : ""}, ${utc}`;
}

/** Local HH:MM:SS. */
function clock(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}
