import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { CopilotDisplayMessage, ProcessDraft } from "@spindlemate/protocol";
import { isPlanPending, planActions, usePlanBusy, usePlanList } from "../../plans.ts";
import { errorMessage } from "../../api.ts";
import { useProjectStore } from "../../projectStore.ts";
import { useStore } from "../../store.ts";
import { openSettings, useUi } from "../../ui.ts";
import { draftStarter, unsureHead } from "../part/sheetModel.ts";
import { tapKeepingKeyboard } from "../../tap.ts";
import { RO_TIP } from "../../util.ts";
import { send } from "../../ws.ts";
import { Icon } from "../shell/icons.tsx";
import { chatBlocks, toolFailed, toolNames, type ChatBlock } from "./chatBlocks.ts";
import { Markdown } from "./Markdown.tsx";
import { MAX_PHOTOS, pastedImages, photoUrl, preparePhoto, uploadPhoto, type Photo } from "./photos.ts";
import { PlanCard } from "./PlanCard.tsx";

function ToolLine({ m }: { m: CopilotDisplayMessage }) {
  const [open, setOpen] = useState(false);
  const failed = toolFailed(m);
  const name = m.toolName ?? "tool";
  const line = m.text.split("\n")[0] ?? "";
  // the text starts with the tool's name, which the row already shows
  const head = line.startsWith(`${name}: `) ? line.slice(name.length + 2) : line.startsWith(`${name} failed: `) ? line.slice(name.length + 1) : line;
  return (
    <div className={`toolline ${failed ? "bad" : ""}`}>
      <button className="link" onClick={() => setOpen(!open)} aria-expanded={open}>
        <i aria-hidden="true" />
        {name}
        {!open && <span className="tg-text faint">{head}</span>}
      </button>
      {open && <pre className="gcode">{m.text}</pre>}
    </div>
  );
}

/**
 * Tool calls with nothing between them, as one row. While the copilot works (`live`) the row shows
 * the call it's on, or the last one; afterwards it says what ran. Press it to list every call.
 */
function ToolGroup({ calls, live, running }: { calls: CopilotDisplayMessage[]; live: boolean; running: readonly { id: string; name: string }[] }) {
  const [open, setOpen] = useState(false);
  const only = calls[0];
  if (!live && calls.length === 1 && only) return <ToolLine m={only} />;
  const failed = calls.filter(toolFailed).length;
  const current = running.at(-1);
  const last = calls.at(-1);
  const count = `${calls.length} tool ${calls.length === 1 ? "call" : "calls"}`;
  const now = current ? `${current.name}…` : last ? (last.text.split("\n")[0] ?? "") : "Thinking…";
  const row = (
    <>
      {live && <i aria-hidden="true" />}
      {calls.length > 0 && !live && <span className={`tg-chev${open ? " open" : ""}`}><Icon.chevron /></span>}
      {live ? <span className="tg-text">{now}</span> : <span className="tg-count">{count}</span>}
      {!live && !open && <span className="tg-text faint">{toolNames(calls)}</span>}
      {live && calls.length > 0 && <span className="tg-count faint">{calls.length} done</span>}
      {failed > 0 && <span className="tg-count tg-bad">{failed} failed</span>}
    </>
  );
  return (
    <div className={`toolgroup${live ? " toolline running" : " toolline"}`}>
      {calls.length === 0 ? (
        <span className="tg-row">{row}</span>
      ) : (
        <button className="link tg-row" aria-expanded={open} title={open ? "Hide the tool calls" : "Show every tool call"} onClick={() => setOpen(!open)}>
          {row}
        </button>
      )}
      {open && calls.length > 0 && (
        <div className="tg-list">
          {calls.map((m) => (
            <ToolLine key={m.id} m={m} />
          ))}
        </div>
      )}
    </div>
  );
}

/** Photos in a sent message: small, and as wide as the chat after a press. */
function SentPhotos({ ids }: { ids: readonly string[] }) {
  const [big, setBig] = useState<string | undefined>(undefined);
  return (
    <div className="photos">
      {ids.map((id) => (
        <button key={id} className={`photo${big === id ? " big" : ""}`} aria-expanded={big === id} title={big === id ? "Make it small again" : "Show it bigger"} onClick={() => setBig(big === id ? undefined : id)}>
          <img src={photoUrl(id)} alt="Photo you sent" />
        </button>
      ))}
    </div>
  );
}

function Message({ m }: { m: CopilotDisplayMessage }) {
  const plans = useStore((s) => s.plans);
  const busy = usePlanBusy();
  switch (m.role) {
    case "user":
      return (
        <div className="msg u">
          {m.images && m.images.length > 0 && <SentPhotos ids={m.images} />}
          {m.text}
        </div>
      );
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

/** `images`: ids of uploaded photos; the text may then be empty. */
export function sendToCopilot(text: string, images: string[] = []): boolean {
  const s = useStore.getState();
  const t = text.trim();
  if ((!t && images.length === 0) || s.link !== "open" || s.turnRunning) return false;
  useStore.setState({ turnRunning: true });
  send({ type: "copilotSend", conversationId: s.conversationId, text: t, ...(images.length ? { images } : {}) });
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

/** The photos waiting in the message box, and sending them (uploaded only when Will sends). */
function usePhotos() {
  const [photos, setPhotos] = useState<Photo[]>([]);
  const [note, setNote] = useState<string | undefined>(undefined);
  /** photos still being read */
  const [reading, setReading] = useState(0);
  const now = useRef(photos);
  const set = (next: Photo[]) => {
    now.current = next;
    setPhotos(next);
  };
  useEffect(() => () => now.current.forEach((p) => URL.revokeObjectURL(p.url)), []);

  const add = async (files: File[]) => {
    if (files.length === 0) return;
    setNote(undefined);
    setReading((n) => n + files.length);
    for (const f of files) {
      try {
        const p = await preparePhoto(f);
        if (now.current.length < MAX_PHOTOS) set([...now.current, p]);
        else {
          URL.revokeObjectURL(p.url);
          setNote(`${MAX_PHOTOS} photos at most in one message.`);
        }
      } catch (e) {
        setNote(errorMessage(e));
      } finally {
        setReading((n) => n - 1);
      }
    }
  };
  const remove = (key: string) => {
    for (const p of now.current) if (p.key === key) URL.revokeObjectURL(p.url);
    set(now.current.filter((p) => p.key !== key));
    setNote(undefined);
  };
  const clear = () => {
    now.current.forEach((p) => URL.revokeObjectURL(p.url));
    set([]);
    setNote(undefined);
  };
  const upload = async (): Promise<string[]> => {
    const ids = await Promise.all(now.current.map(async (p) => (p.id ??= await uploadPhoto(p))));
    return ids;
  };
  return { photos, note, setNote, reading: reading > 0, add, remove, clear, upload };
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
  const { photos, note, setNote, reading, add, remove, clear, upload } = usePhotos();
  const [sending, setSending] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const camera = useRef<HTMLInputElement>(null);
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

  const submit = async () => {
    if (sending || reading) return;
    if (photos.length === 0) {
      if (sendToCopilot(text)) setText("");
      return;
    }
    if (off || turnRunning) return;
    setSending(true);
    setNote(undefined);
    try {
      const ids = await upload();
      if (sendToCopilot(text, ids)) {
        setText("");
        clear();
      } else setNote("Not sent: the copilot is busy or the connection dropped. Send it again in a moment.");
    } catch (e) {
      setNote(`Not sent: ${errorMessage(e)}`);
    } finally {
      setSending(false);
    }
  };
  const pick = (e: React.ChangeEvent<HTMLInputElement>) => {
    void add(Array.from(e.target.files ?? []));
    e.target.value = ""; // so the same photo can be picked again
  };

  // working and not writing (a model may send a bare newline before a call): the chat ends in the
  // row that shows the current tool call
  const writing = streaming.trim() !== "";
  const working = turnRunning && !writing;
  const before = chatBlocks(messages.slice(0, at), working && !draft);
  const after = draft ? chatBlocks(messages.slice(at), working, "note") : [];
  const tail = working ? (draft ? after : before).at(-1) : undefined;
  const block = (b: ChatBlock) =>
    b.kind === "tools" ? <ToolGroup key={b.key} calls={b.calls} live={b === tail} running={b === tail ? liveTools : []} /> : <Message key={b.key} m={b.message} />;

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
        {before.map(block)}
        {draft && <DraftNote d={draft} />}
        {after.map(block)}
        {writing && (
          <div className="msg a streaming">
            <div className="who">Copilot</div>
            <Markdown text={streaming} />
          </div>
        )}
      </div>
      <div className="composer">
        {(photos.length > 0 || reading) && (
          <div className="photos" aria-label="Photos to send">
            {photos.map((p, i) => (
              <div key={p.key} className="photo">
                <img src={p.url} alt={`Photo ${i + 1} to send`} />
                <button className="photo-x" aria-label={`Remove photo ${i + 1}`} title="Remove this photo" disabled={sending} onClick={() => remove(p.key)}>
                  <Icon.x />
                </button>
              </div>
            ))}
            {reading && <span className="faint small">Reading photo…</span>}
          </div>
        )}
        {note !== undefined && (
          <div className="photo-note small" role="alert">
            {note}
          </div>
        )}
        <div className="box">
          <input ref={picker} type="file" accept="image/*" multiple hidden aria-label="Photo files" onChange={pick} />
          <input ref={camera} type="file" accept="image/*" capture="environment" hidden aria-label="Camera photo" onChange={pick} />
          <button className="attach" aria-label="Add photos" title="Add photos (or paste one)" disabled={off || sending} onClick={() => picker.current?.click()}>
            <Icon.image />
          </button>
          <button className="attach attach-camera" aria-label="Take a photo" title="Take a photo" disabled={off || sending} onClick={() => camera.current?.click()}>
            <Icon.camera />
          </button>
          <textarea
            ref={input}
            value={text}
            rows={1}
            disabled={off}
            readOnly={sending}
            aria-label="Message the copilot"
            placeholder={draft ? (draft.origin.kind === "session" ? "Tell me what you did, or what to change…" : "Ask about the draft, or tell me what to change…") : "Ask, or describe what to do…"}
            title={readOnly ? `${RO_TIP}: plans can be proposed but not run` : "Enter to send, Shift+Enter for a new line"}
            onChange={(e) => setText(e.target.value)}
            onPaste={(e) => {
              const files = pastedImages(e.clipboardData);
              if (files.length === 0 || sending) return;
              e.preventDefault();
              void add(files);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void submit();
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
            <button className="primary" disabled={off || sending || reading || (text.trim() === "" && photos.length === 0)} title="Send (Enter)" {...tapKeepingKeyboard(() => void submit())}>
              {sending ? "Sending…" : "Send"}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
