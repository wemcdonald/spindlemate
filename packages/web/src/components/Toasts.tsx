import { useEffect, useState } from "react";
import { dismissToast, useStore, type Toast } from "../store.ts";

/**
 * How long a toast stays, in ms; undefined until dismissed. Notices go after a few seconds. An error
 * about something that can clear (it has a topic) stays until the server says it cleared; any other
 * error reports one action that failed, and goes after a while.
 */
export function toastLifetime(t: Pick<Toast, "level" | "topic" | "sticky">): number | undefined {
  if (t.sticky) return undefined;
  if (t.level !== "error") return 6000;
  return t.topic === undefined ? 20_000 : undefined;
}

function Item({ t }: { t: Toast }) {
  const ms = toastLifetime(t);
  useEffect(() => {
    if (ms === undefined) return;
    const timer = setTimeout(() => dismissToast(t.id), ms);
    return () => clearTimeout(timer);
  }, [t.id, ms]);
  return (
    <div className={`toast toast-${t.level}`} role={t.level === "error" ? "alert" : "status"}>
      <div className="toast-main">
        <strong>{t.title}</strong>
        {t.body && <div className="small">{t.body}</div>}
      </div>
      <button className="link" aria-label="Dismiss" title="Dismiss" onClick={() => dismissToast(t.id)}>✕</button>
    </div>
  );
}

export function Toasts() {
  const toasts = useStore((s) => s.toasts);
  return <div className="toasts">{toasts.map((t) => <Item key={t.id} t={t} />)}</div>;
}

export function NotifyButton() {
  const supported = typeof Notification !== "undefined";
  const [perm, setPerm] = useState<string>(supported ? Notification.permission : "denied");
  if (!supported || perm !== "default") return null;
  return (
    <button
      className="small"
      onClick={() => {
        try {
          void Promise.resolve(Notification.requestPermission()).then(setPerm).catch(() => undefined);
        } catch {
          /* ignore */
        }
      }}
    >
      Enable desktop notifications
    </button>
  );
}
