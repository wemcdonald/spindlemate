import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { CopilotDisplayMessage, ProcessDraft } from "@mc/protocol";
import { isPlanPending, planActions, usePlanBusy, usePlanList } from "../../plans.ts";
import { useProjectStore } from "../../projectStore.ts";
import { useStore } from "../../store.ts";
import { openSettings, useUi } from "../../ui.ts";
import { draftStarter, unsureHead } from "../part/sheetModel.ts";
import { RO_TIP } from "../../util.ts";
import { send } from "../../ws.ts";
import { Markdown } from "./Markdown.tsx";
import { PlanCard } from "./PlanCard.tsx";

function ToolLine({ m }: { m: CopilotDisplayMessage }) {
  const [open, setOpen] = useState(false);
  const failed = /\bfailed:|rejected/.test(m.text);
  const head = m.text.split("\n")[0] ?? "";
  return (
    <div className={`toolline ${failed ? "bad" : ""}`}>
      <button className="link" onClick={() => setOpen(!open)} aria-expanded={open}>
        <i aria-hidden="true" />
        {m.toolName ?? "tool"}
        {!open && <span className="faint"> {head.length > 70 ? `${head.slice(0, 70)}…` : head}</span>}
      </button>
      {open && <pre className="gcode">{m.text}</pre>}
    </div>
  );
}

function Message({ m }: { m: CopilotDisplayMessage }) {
  const plans = useStore((s) => s.plans);
  const busy = usePlanBusy();
  switch (m.role) {
    case "user":
      return <div className="msg u">{m.text}</div>;
    case "assistant":
      return (
        <div className="msg a">
          <div className="who">Copilot</div>
          <Markdown text={m.text} />
        </div>
      );
    case "tool":
      return <ToolLine m={m} />;
    case "plan": {
      const plan = m.planId !== undefined ? plans[m.planId] : undefined;
      if (!plan) return <div className="msg event">Plan: {m.text}</div>;
      return <PlanCard plan={plan} actions={planActions} busy={busy} />;
    }
    case "event":
      return <div className="msg event">{m.text}</div>;
    case "error":
      return <div className="msg err">{m.text}</div>;
  }
}

function ProviderHint() {
  const ai = useStore((s) => s.settings?.ai);
  if (ai === undefined) return null;
  if (ai.keySource !== "none") return null;
  return (
    <div className="banner banner-warn small" role="status">
      {ai.provider === "anthropic" ? "The copilot has no API key, so it can't answer yet. " : "No API key for the OpenAI-compatible server (a local one may not need it). "}
      <button className="link small" onClick={() => openSettings("copilot")}>
        Settings → Copilot
      </button>
    </div>
  );
}

/** Conversation picker + New, in the Copilot pane header. */
export function CopilotHeader() {
  const conversations = useStore((s) => s.conversations);
  const conversationId = useStore((s) => s.conversationId);
  const off = useStore((s) => s.link !== "open");
  return (
    <div className="cp-head">
      <select
        aria-label="Conversation"
        title="Switch to another copilot conversation"
        value={conversationId ?? ""}
        disabled={off}
        onChange={(e) => {
          if (e.target.value) send({ type: "copilotOpen", conversationId: e.target.value });
        }}
      >
        {conversationId === undefined && <option value="">New conversation</option>}
        {conversations.map((c) => (
          <option key={c.id} value={c.id}>
            {c.title}
          </option>
        ))}
      </select>
      <button className="small" disabled={off} title="Start a new copilot conversation" onClick={() => send({ type: "copilotNew" })}>
        New
      </button>
    </div>
  );
}

/** Plans waiting or running that this conversation doesn't show (UI routines, MCP, other chats). */
function OutsidePlans() {
  const plans = usePlanList();
  const messages = useStore((s) => s.messages);
  const busy = usePlanBusy();
  const shown = new Set(messages.map((m) => m.planId).filter((x): x is string => x !== undefined));
  const outside = plans.filter((p) => isPlanPending(p) && !shown.has(p.id));
  if (outside.length === 0) return null;
  return (
    <div className="outside-plans">
      {outside.map((p) => (
        <PlanCard key={p.id} plan={p} actions={planActions} busy={busy} />
      ))}
    </div>
  );
}

/** The draft the sheet shows, if any (the copilot explains it and takes edits to it). */
function useOpenDraft(): ProcessDraft | undefined {
  const id = useUi((s) => (s.sheet?.kind === "draft" ? s.sheet.draftId : undefined));
  return useProjectStore((s) => (id !== undefined ? s.drafts[id] : undefined));
}

/**
 * The copilot's note when a draft sheet opens: what it read and what it wasn't sure of. Built from
 * the draft (its guesses and open questions), not asked of the model; it isn't part of the
 * conversation.
 */
function DraftNote({ d }: { d: ProcessDraft }) {
  const s = draftStarter(d);
  return (
    <div className="msg a draft-note" role="note" aria-label="About this draft">
      <div className="who">Copilot · {d.partId === undefined ? "new Part" : "this draft"}</div>
      <p>{s.lead}</p>
      {s.unsure.length > 0 && (
        <>
          <p>{unsureHead(s.unsure.length)}</p>
          <ul>
            {s.unsure.map((u) => (
              <li key={u}>{u}</li>
            ))}
          </ul>
        </>
      )}
      <p className="faint">{s.tail}</p>
    </div>
  );
}

export function sendToCopilot(text: string): boolean {
  const s = useStore.getState();
  const t = text.trim();
  if (!t || s.link !== "open" || s.turnRunning) return false;
  useStore.setState({ turnRunning: true });
  send({ type: "copilotSend", conversationId: s.conversationId, text: t });
  return true;
}

/**
 * The message box grows with what you type, up to its CSS max-height, so you can see it all. CSS
 * `field-sizing: content` does this where the browser has it; this covers the rest (older Safari).
 */
function useGrowWithText(ref: React.RefObject<HTMLTextAreaElement | null>, text: string): void {
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || (typeof CSS !== "undefined" && CSS.supports("field-sizing", "content"))) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, [ref, text]);
}

export function CopilotBody() {
  const messages = useStore((s) => s.messages);
  const streaming = useStore((s) => s.streaming);
  const turnRunning = useStore((s) => s.turnRunning);
  const liveTools = useStore((s) => s.liveTools);
  const conversationId = useStore((s) => s.conversationId);
  const readOnly = useStore((s) => s.readOnly);
  const off = useStore((s) => s.link !== "open");
  const [text, setText] = useState("");
  const input = useRef<HTMLTextAreaElement>(null);
  useGrowWithText(input, text);
  const log = useRef<HTMLDivElement>(null);
  const draft = useOpenDraft();
  // the draft note sits where the conversation was when the sheet opened
  const noteAt = useRef<{ id: string; at: number } | undefined>(undefined);
  if (draft && noteAt.current?.id !== draft.id) noteAt.current = { id: draft.id, at: messages.length };
  if (!draft) noteAt.current = undefined;
  const at = noteAt.current ? Math.min(noteAt.current.at, messages.length) : messages.length;

  useEffect(() => {
    const el = log.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages, streaming, liveTools, draft?.id]);

  const submit = () => {
    if (sendToCopilot(text)) setText("");
  };

  return (
    <div className="copilot">
      <ProviderHint />
      <div className="log" ref={log}>
        <OutsidePlans />
        {messages.length === 0 && !turnRunning && !draft && (
          <div className="empty">
            Ask the copilot to inspect the machine or propose a plan, e.g. “probe the top of the stock”. Plans always wait for your approval.
          </div>
        )}
        {messages.slice(0, at).map((m) => (
          <Message key={m.id} m={m} />
        ))}
        {draft && <DraftNote d={draft} />}
        {messages.slice(at).map((m) => (
          <Message key={m.id} m={m} />
        ))}
        {streaming !== "" && (
          <div className="msg a streaming">
            <div className="who">Copilot</div>
            <Markdown text={streaming} />
          </div>
        )}
        {liveTools.map((t) => (
          <div key={t.id} className="toolline running">
            <span><i aria-hidden="true" />{t.name}…</span>
          </div>
        ))}
        {turnRunning && streaming === "" && liveTools.length === 0 && <div className="toolline running"><span><i aria-hidden="true" />Thinking…</span></div>}
      </div>
      <div className="composer">
        <div className="box">
          <textarea
            ref={input}
            value={text}
            rows={1}
            disabled={off}
            aria-label="Message the copilot"
            placeholder={draft ? (draft.origin.kind === "session" ? "Tell me what you did, or what to change…" : "Ask about the draft, or tell me what to change…") : "Ask, or describe what to do…"}
            title={readOnly ? `${RO_TIP}: plans can be proposed but not run` : "Enter to send, Shift+Enter for a new line"}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                submit();
              }
            }}
          />
          {turnRunning ? (
            <button
              className="danger"
              title="Stop the copilot's current reply"
              onClick={() => {
                if (conversationId !== undefined) send({ type: "copilotCancel", conversationId });
              }}
            >
              Cancel
            </button>
          ) : (
            <button className="primary" disabled={off || text.trim() === ""} title="Send (Enter)" onClick={submit}>
              Send
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
