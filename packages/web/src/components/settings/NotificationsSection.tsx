import { useCallback, useEffect, useState } from "react";
import { PUSH_KINDS, type PushDevicePublic, type PushInfo, type PushKind } from "@spindlemate/protocol";
import { api, errorMessage } from "../../api.ts";
import { toNative, useNativeApp } from "../../nativeApp.ts";
import { addToast } from "../../store.ts";

function Phone({ d, here, allowed, reload }: { d: PushDevicePublic; here: boolean; allowed: boolean; reload: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const act = async (fn: () => Promise<unknown>, failed: string) => {
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      addToast({ level: "error", title: failed, body: errorMessage(e) });
    }
    await reload();
    setBusy(false);
  };
  const toggle = (k: PushKind, on: boolean) => act(() => api("PATCH", `/api/push/devices/${d.id}`, { prefs: { [k]: on } }), "Not saved");
  return (
    <fieldset className="settings-section features" aria-label={d.name}>
      <h2 className="phone-name">
        {d.name}
        {here ? " (this one)" : ""}
      </h2>
      {!d.hasToken && <p className="warn-t small">{here ? (allowed ? "Waiting for Apple to give this phone a push address." : "Notifications are off for Spindlemate on this phone.") : "This phone isn't taking notifications. Open the app on it to turn them on."}</p>}
      {d.hasToken && d.lastError !== undefined && <p className="warn-t small">Apple refused the last one: {d.lastError}</p>}
      {PUSH_KINDS.map((k) => (
        <label className="feat-toggle" key={k.id}>
          <input type="checkbox" checked={d.prefs[k.id]} disabled={busy} onChange={(e) => void toggle(k.id, e.target.checked)} />
          <span>
            <b>{k.label}</b>
            <span className="dim small">{k.note}</span>
          </span>
        </label>
      ))}
      <div className="btnrow tight">
        <button disabled={busy || !d.hasToken} onClick={() => void act(() => api("POST", `/api/push/devices/${d.id}/test`, {}), "Test not sent")}>
          Send a test
        </button>
        {!here && (
          <button disabled={busy} title="Stop sending to this phone" onClick={() => void act(() => api("DELETE", `/api/push/devices/${d.id}`), "Not removed")}>
            Remove
          </button>
        )}
      </div>
    </fieldset>
  );
}

/** Settings → Notifications: which phones get them, and about what. */
export function NotificationsSection() {
  const app = useNativeApp();
  const [info, setInfo] = useState<PushInfo | undefined>(undefined);
  const load = useCallback(async () => {
    try {
      setInfo(await api<PushInfo>("GET", "/api/push"));
    } catch (e) {
      addToast({ level: "error", title: "Couldn't load the phones", body: errorMessage(e) });
    }
  }, []);
  // again when the app says it has registered, or that notifications were allowed
  useEffect(() => void load(), [load, app]);
  if (!info) return <p className="dim">Loading…</p>;
  const devices = [...info.devices].sort((a, b) => Number(b.id === app?.deviceId) - Number(a.id === app?.deviceId));
  return (
    <>
      {!info.configured && (
        <p className="warn-t small">
          The server has no Apple push key, so it can't send any. Set <code>APNS_KEY_FILE</code>, <code>APNS_KEY_ID</code> and <code>APNS_TEAM_ID</code> in its settings file and restart it.
        </p>
      )}
      {app && app.notifications !== "allowed" && (
        <div className="btnrow tight">
          <button className="active" onClick={() => toNative({ type: "allowNotifications" })}>
            {app.notifications === "denied" ? "Turn on in iOS Settings" : "Allow notifications"}
          </button>
        </div>
      )}
      {devices.length === 0 && <p className="dim">{app ? "This phone hasn't registered yet." : "No phones yet. Install the iOS app and sign in; it shows up here."}</p>}
      {devices.map((d) => (
        <Phone key={d.id} d={d} here={d.id === app?.deviceId} allowed={app?.notifications === "allowed"} reload={load} />
      ))}
      {app && (
        <p className="dim small">
          Connected to {app.server ?? location.origin}. <button className="small" onClick={() => toNative({ type: "changeServer" })}>Change server</button>
        </p>
      )}
    </>
  );
}
