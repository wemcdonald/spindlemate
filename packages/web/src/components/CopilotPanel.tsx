import { Markdown } from "./Markdown.tsx";
import { useEffect, useRef, useState } from "react";
import type { CopilotDisplayMessage } from "@mc/protocol";
import { planActions, usePlanBusy } from "../plans.ts";
import { useStore } from "../store.ts";
import { RO_TIP } from "../util.ts";
import { send } from "../ws.ts";
import { PlanCard } from "./PlanCard.tsx";

function ToolLine({ m }: { m: CopilotDisplayMessage }) {
  const [open, setOpen] = useState(false);
  const failed = /\bfailed:|rejected/.test(m.text);
  const head = m.text.split("\n")[0] ?? "";
  return (
    <div className={`cp-tool ${failed ? "bad" : "dim"}`}>
      <button className="link small" onClick={() => setOpen(!open)} aria-expanded={open}>
        {open ? "▾" : "▸"} {m.toolName ?? "tool"}
        {!open && <span className="dim"> {head.length > 70 ? `${head.slice(0, 70)}…` : head}</span>}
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
      return <div className="cp-msg cp-user">{m.text}</div>;
    case "assistant":
      return <div className="cp-msg cp-assistant"><Markdown text={m.text} /></div>;
    case "tool":
      return <ToolLine m={m} />;
    case "plan": {
      const plan = m.planId !== undefined ? plans[m.planId] : undefined;
      if (!plan) return <div className="cp-msg cp-event">Plan: {m.text}</div>;
      return <PlanCard plan={plan} actions={planActions} busy={busy} />;
    }
    case "event":
      return <div className="cp-msg cp-event">{m.text}</div>;
    case "error":
      return <div className="cp-msg cp-error">{m.text}</div>;
  }
}

function ProviderHint() {
  const ai = useStore((s) => s.settings?.ai);
  if (ai === undefined) return null;
  if (ai.provider === "openai" && !ai.hasApiKey) {
    return (
      <div className="banner banner-warn small" role="status">
        The AI provider is not configured: the OpenAI-compatible provider needs an API key. Add one under Settings, then AI.
      </div>
    );
  }
  return null;
}

export function CopilotPanel() {
  const { messages, streaming, turnRunning, liveTools, conversations, conversationId, link, readOnly } = useStore();
  const [text, setText] = useState("");
  const log = useRef<HTMLDivElement>(null);
  const off = link !== "open";

  useEffect(() => {
    const el = log.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages, streaming, liveTools]);

  const submit = () => {
    const t = text.trim();
    if (!t || off || turnRunning) return;
    useStore.setState({ turnRunning: true });
    send({ type: "copilotSend", conversationId, text: t });
    setText("");
  };

  const fresh = () => {
    send({ type: "copilotNew" });
  };

  return (
    <section className="panel copilot">
      <header className="panel-head">
        <span>Copilot</span>
        <span className="cp-tools">
          <select
            aria-label="Conversation"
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
          <button disabled={off} onClick={fresh}>
            New
          </button>
        </span>
      </header>
      <ProviderHint />
      <div className="cp-log" ref={log}>
        {messages.length === 0 && !turnRunning && (
          <div className="dim small">
            Ask the copilot to inspect the machine or propose a plan, e.g. "probe the top of the stock". Plans always wait for your approval.
          </div>
        )}
        {messages.map((m) => (
          <Message key={m.id} m={m} />
        ))}
        {streaming !== "" && <div className="cp-msg cp-assistant streaming"><Markdown text={streaming} /></div>}
        {liveTools.map((t) => (
          <div key={t.id} className="cp-tool dim small">
            ⏳ {t.name}…
          </div>
        ))}
        {turnRunning && streaming === "" && liveTools.length === 0 && <div className="dim small">Thinking…</div>}
      </div>
      <div className="cp-in">
        <textarea
          value={text}
          rows={2}
          disabled={off}
          placeholder="Message the copilot (Enter to send, Shift+Enter for a new line)"
          title={readOnly ? `${RO_TIP}: plans can be proposed but not run` : undefined}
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
            onClick={() => {
              if (conversationId !== undefined) send({ type: "copilotCancel", conversationId });
            }}
          >
            Cancel
          </button>
        ) : (
          <button className="active" disabled={off || text.trim() === ""} onClick={submit}>
            Send
          </button>
        )}
      </div>
    </section>
  );
}
