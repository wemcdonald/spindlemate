import type { ClientMessage, CopilotEvent, ServerMessage, SessionInfo } from "@spindlemate/protocol";
import { inApp } from "./nativeApp.ts";
import { trackPresence } from "./presence.ts";
import { handleProjectMessage } from "./projectStore.ts";
import { setCuttingTools } from "./cuttingTools.ts";
import { setLeveling } from "./leveling.ts";
import { addOffsetChange, addToast, appendConsole, IDLE_JOB, resolveToasts, useStore } from "./store.ts";
import { shownDraftId, useUi } from "./ui.ts";

/** Desktop notifications still showing, by topic, so a resolved condition closes its notification too. */
const shown = new Map<string, Notification>();

function desktopNotify(title: string, body: string | undefined, topic?: string): void {
  try {
    if (typeof Notification !== "undefined" && Notification.permission === "granted") {
      const n = new Notification(title, { ...(body !== undefined ? { body } : {}), ...(topic ? { tag: topic } : {}) });
      if (topic) {
        shown.get(topic)?.close();
        shown.set(topic, n);
        n.onclose = () => {
          if (shown.get(topic) === n) shown.delete(topic);
        };
      }
    }
  } catch {
    /* ignore */
  }
}

function closeDesktopNotify(topic: string): void {
  const n = shown.get(topic);
  shown.delete(topic);
  try {
    n?.close();
  } catch {
    /* ignore */
  }
}

let socket: WebSocket | undefined;
let attempt = 0;
let timer: ReturnType<typeof setTimeout> | undefined;

function url(): string {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${location.host}/ws`;
}

function handleCopilot(ev: CopilotEvent): void {
  const set = useStore.setState;
  const cur = useStore.getState();
  if (ev.kind === "started") {
    // adopt the conversation the server just created for our first message
    // (or a replacement conversation, when the provider changed since the open one began)
    if (cur.conversationId === ev.conversationId) {
      set({ turnRunning: true, streaming: "", liveTools: [] });
    } else if (cur.conversationId === undefined || cur.turnRunning) {
      set({ conversationId: ev.conversationId, messages: [], turnRunning: true, streaming: "", liveTools: [] });
    }
    return;
  }
  if (ev.conversationId !== cur.conversationId) {
    if (ev.kind === "done") send({ type: "copilotList" });
    return;
  }
  switch (ev.kind) {
    case "delta":
      set({ streaming: cur.streaming + ev.text });
      break;
    case "message":
      if (cur.messages.some((m) => m.id === ev.message.id)) break;
      set({ messages: [...cur.messages, ev.message], streaming: ev.message.role === "assistant" ? "" : cur.streaming });
      break;
    case "toolCall":
      set({ liveTools: [...cur.liveTools, { id: ev.id, name: ev.name }] });
      break;
    case "toolResult":
      set({ liveTools: cur.liveTools.filter((t) => t.id !== ev.id) });
      break;
    case "plan":
      break; // the `plan` message carries the data
    case "error":
      set({ lastError: ev.message });
      break;
    case "done":
      set({ turnRunning: false, streaming: "", liveTools: [] });
      send({ type: "copilotList" });
      break;
  }
}

function handle(msg: ServerMessage): void {
  // The project slice (parts/runs/processes) sees every message first. Its return value is
  // informational: the core machine-state types below are always applied here too, so the shell
  // (attention strip, instrument, bed) works whatever the project slice does.
  try {
    handleProjectMessage(msg);
  } catch {
    /* a project-slice bug must not take down the machine link */
  }
  handleCore(msg);
}

function handleCore(msg: ServerMessage): void {
  const set = useStore.setState;
  switch (msg.type) {
    case "hello":
      set({
        readOnly: msg.readOnly,
        homed: msg.homed,
        homedRestored: msg.homedRestored,
        connection: msg.connection,
        identity: msg.identity,
        status: msg.status,
        diagnose: msg.diagnose,
        console: [],
        library: msg.library,
        job: msg.job,
      });
      if (msg.status) set({ statusAt: Date.now() });
      appendConsole(msg.console);
      if (msg.job.libraryId) set({ previewId: msg.job.libraryId });
      break;
    case "library":
      set({ library: msg.files });
      break;
    case "loadFile":
      // An agent loaded a file: show it in the job strip and draw its toolpath, like Show on bed.
      set({ previewId: msg.id });
      useUi.setState((s) => ({ layers: { ...s.layers, toolpath: true } }));
      addToast({ level: "info", title: "File loaded", body: msg.name });
      break;
    case "homed":
      set({ homed: msg.homed, homedRestored: msg.restored });
      break;
    case "job": {
      const prev = useStore.getState().job;
      set({ job: msg.job });
      if (msg.job.libraryId && msg.job.libraryId !== prev.libraryId && msg.job.phase !== "idle") {
        set({ previewId: msg.job.libraryId });
      }
      break;
    }
    case "notify":
      addToast({ level: msg.level, title: msg.title, body: msg.body, topic: msg.topic });
      desktopNotify(msg.title, msg.body, msg.topic);
      break;
    case "notifyResolved":
      resolveToasts(msg.topic);
      closeDesktopNotify(msg.topic);
      break;
    case "status":
      set({ status: msg.status, statusAt: Date.now() });
      break;
    case "diagnose":
      set({ diagnose: msg.diagnose });
      break;
    case "connection":
      set({ connection: msg.connection, identity: msg.identity });
      break;
    case "console":
      appendConsole([msg.line]);
      break;
    case "files":
      set({ filesDir: msg.dir, files: msg.entries });
      break;
    case "settings":
      set({ settings: msg.settings });
      break;
    case "cuttingTools":
      setCuttingTools(msg.tools);
      break;
    case "leveling":
      setLeveling(msg.state);
      break;
    case "copilot":
      handleCopilot(msg.event);
      break;
    case "conversation":
      set({ conversationId: msg.conversation.id, messages: msg.messages, streaming: "", liveTools: [], turnRunning: false });
      break;
    case "conversations":
      set({ conversations: msg.conversations });
      break;
    case "plan":
      set((s) => ({ plans: { ...s.plans, [msg.plan.id]: msg.plan } }));
      break;
    case "plans":
      set((s) => ({ plans: { ...s.plans, ...Object.fromEntries(msg.plans.map((p) => [p.id, p])) } }));
      break;
    case "codeAsks":
      set({ codeAsks: msg.asks });
      break;
    case "toolState":
      set({ toolState: msg.tool, probeState: msg.probe });
      break;
    case "zRebased":
      useStore.setState({ zRebased: msg.origins });
      break;
    case "offsetChange":
      addOffsetChange(msg.change);
      break;
    case "readoutExplanation":
      set((s) => ({ explanations: { ...s.explanations, [msg.explanation.axis]: msg.explanation } }));
      break;
    case "aiLock":
      set({ aiLock: msg.lock });
      break;
    case "humanRequests":
      set({ humanRequests: msg.requests });
      break;
    case "run":
      set((s) => ({ runStatus: { ...s.runStatus, [msg.run.id]: msg.run.status } }));
      break;
    case "runs":
      set({ runStatus: Object.fromEntries(msg.runs.map((r) => [r.id, r.status])) });
      break;
    case "error":
      set({ lastError: msg.message, turnRunning: false });
      addToast({ level: "error", title: "Error", body: msg.message });
      desktopNotify("Error", msg.message);
      appendConsole([{ ts: Date.now(), dir: "error", source: "server", text: msg.message }]);
      break;
  }
}

export function connectSocket(): void {
  if (timer) clearTimeout(timer);
  useStore.setState({ link: "connecting" });
  const ws = new WebSocket(url());
  socket = ws;
  ws.onopen = () => {
    attempt = 0;
    useStore.setState({ link: "open" });
    presence.resend();
    send({ type: "listFiles", dir: useStore.getState().filesDir });
    send({ type: "plansList" });
    send({ type: "copilotList" });
    send({ type: "suggestionsList" });
    // a draft sheet open across a reconnect: the copilot should still know which draft it is
    const draftId = shownDraftId();
    if (draftId !== undefined) send({ type: "draftShown", draftId });
  };
  ws.onmessage = (ev) => {
    try {
      handle(JSON.parse(String(ev.data)) as ServerMessage);
    } catch {
      /* ignore malformed */
    }
  };
  ws.onclose = () => {
    if (socket !== ws) return;
    useStore.setState({ link: "closed", connection: "disconnected", job: IDLE_JOB });
    const delay = Math.min(10000, 500 * 2 ** attempt++);
    timer = setTimeout(() => void reconnectIfAllowed(), delay);
  };
  ws.onerror = () => ws.close();
}

const presence = trackPresence((active) => send({ type: "presence", active }));

// Back from the background: iOS drops a hidden page's connection, sometimes without telling it.
let hiddenAt = 0;
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") {
    hiddenAt = Date.now();
    return;
  }
  if (!socket) return;
  const dead = socket.readyState !== WebSocket.OPEN && socket.readyState !== WebSocket.CONNECTING;
  if (dead || (inApp() && Date.now() - hiddenAt > 5000)) {
    attempt = 0;
    const old = socket;
    socket = undefined;
    old.close();
    void reconnectIfAllowed();
  }
});

/** A rejected upgrade (401) looks like any close, so ask the session endpoint before retrying. */
async function reconnectIfAllowed(): Promise<void> {
  try {
    const res = await fetch("/api/session", { credentials: "same-origin" });
    const session = (await res.json()) as SessionInfo;
    useStore.setState({ session });
    if (session.authRequired && !session.loggedIn) return; // the login screen takes over
  } catch {
    /* server down: keep retrying */
  }
  connectSocket();
}

/** Close the socket and stop reconnecting (logout). */
export function disconnectSocket(): void {
  if (timer) clearTimeout(timer);
  const ws = socket;
  socket = undefined;
  ws?.close();
  useStore.setState({ link: "closed", connection: "disconnected", job: IDLE_JOB });
}

export function send(msg: ClientMessage): void {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(msg));
}
