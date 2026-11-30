import type { ClientMessage, ServerMessage, SessionInfo } from "@mc/protocol";
import { addToast, appendConsole, IDLE_JOB, useStore } from "./store.ts";

function desktopNotify(title: string, body: string | undefined): void {
  try {
    if (typeof Notification !== "undefined" && Notification.permission === "granted") {
      new Notification(title, body !== undefined ? { body } : undefined);
    }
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

function handle(msg: ServerMessage): void {
  const set = useStore.setState;
  switch (msg.type) {
    case "hello":
      set({
        readOnly: msg.readOnly,
        connection: msg.connection,
        identity: msg.identity,
        status: msg.status,
        diagnose: msg.diagnose,
        console: msg.console,
        library: msg.library,
        job: msg.job,
      });
      if (msg.job.libraryId) set({ previewId: msg.job.libraryId });
      break;
    case "library":
      set({ library: msg.files });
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
      addToast({ level: msg.level, title: msg.title, body: msg.body });
      desktopNotify(msg.title, msg.body);
      break;
    case "status":
      set({ status: msg.status });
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
    case "error":
      set({ lastError: msg.message });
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
    send({ type: "listFiles", dir: useStore.getState().filesDir });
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
