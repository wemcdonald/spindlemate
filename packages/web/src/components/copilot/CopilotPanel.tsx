import { useEffect, useRef, useState } from "react";
import type { CopilotDisplayMessage } from "@mc/protocol";
import { isPlanPending, planActions, usePlanBusy, usePlanList } from "../../plans.ts";
import { useStore } from "../../store.ts";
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
      if (!plan) return <div className="msg ev">Plan: {m.text}</div>;
      return <PlanCard plan={plan} actions={planActions} busy={busy} />;
    }
    case "event":
      return <div className="msg ev">{m.text}</div>;
    case "error":
      return <div className="msg err">{m.text}</div>;
  }
}

function ProviderHint() {
  const ai = useStore((s) => s.settings?.ai);
  if (ai === undefined) return null;
  if (ai.provider === "openai" && !ai.hasApiKey) {
    return (
      <div className="banner banner-warn small" role="status">
        The AI provider is not configured: the OpenAI-compatible provider needs an API key. Add one under Settings → AI.
      </div>
    );
  }
  return null;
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

export function sendToCopilot(text: string): boolean {
  const s = useStore.getState();
  const t = text.trim();
  if (!t || s.link !== "open" || s.turnRunning) return false;
  useStore.setState({ turnRunning: true });
  send({ type: "copilotSend", conversationId: s.conversationId, text: t });
  return true;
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
  const log = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = log.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages, streaming, liveTools]);

  const submit = () => {
    if (sendToCopilot(text)) setText("");
  };

  return (
    <div className="copilot">
      <ProviderHint />
      <div className="log" ref={log}>
        <OutsidePlans />
        {messages.length === 0 && !turnRunning && (
          <div className="empty">
            Ask the copilot to inspect the machine or propose a plan, e.g. “probe the top of the stock”. Plans always wait for your approval.
          </div>
        )}
        {messages.map((m) => (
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
            value={text}
            rows={1}
            disabled={off}
            aria-label="Message the copilot"
            placeholder="Ask, or describe what to do…"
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
