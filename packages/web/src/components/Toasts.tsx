import { useEffect, useState } from "react";
import { dismissToast, useStore, type Toast } from "../store.ts";

function Item({ t }: { t: Toast }) {
  useEffect(() => {
    if (t.level === "error") return;
    const timer = setTimeout(() => dismissToast(t.id), 6000);
    return () => clearTimeout(timer);
  }, [t.id, t.level]);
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
