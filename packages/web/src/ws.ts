import type { ClientMessage, ServerMessage } from "@mc/protocol";
import { appendConsole, useStore } from "./store.ts";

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
      });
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
    case "error":
      set({ lastError: msg.message });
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
    useStore.setState({ link: "closed", connection: "disconnected" });
    const delay = Math.min(10000, 500 * 2 ** attempt++);
    timer = setTimeout(connectSocket, delay);
  };
  ws.onerror = () => ws.close();
}

export function send(msg: ClientMessage): void {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(msg));
}
