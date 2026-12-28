import type { PublicSettings, SessionInfo } from "@spindlemate/protocol";
import { api } from "./api.ts";
import { toNative } from "./nativeApp.ts";
import { useStore } from "./store.ts";
import { connectSocket, disconnectSocket } from "./ws.ts";

/** Ask the server whether a login is needed; connect the socket and load settings when allowed. */
export async function bootstrap(): Promise<void> {
  try {
    const session = await api<SessionInfo>("GET", "/api/session");
    useStore.setState({ session });
    if (!session.authRequired || session.loggedIn) {
      connectSocket();
      void loadSettings();
    }
  } catch {
    setTimeout(() => void bootstrap(), 2000);
  }
}

export async function loadSettings(): Promise<void> {
  try {
    useStore.setState({ settings: await api<PublicSettings>("GET", "/api/settings") });
  } catch {
    /* shown as "loading" until the next settings broadcast */
  }
}

export async function login(password: string): Promise<void> {
  await api<unknown>("POST", "/api/login", { password });
  await bootstrap();
}

export async function logout(): Promise<void> {
  await api<unknown>("POST", "/api/logout", {});
  toNative({ type: "signedOut" });
  disconnectSocket();
  useStore.setState({ session: { authRequired: true, loggedIn: false }, settings: undefined });
}

/** Set (or change) the password. The server signs this browser in. */
export async function setPassword(password: string): Promise<void> {
  await api<unknown>("POST", "/api/password", { password });
  useStore.setState({ session: { authRequired: true, loggedIn: true } });
  await loadSettings();
}
