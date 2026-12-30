import { useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { errorMessage } from "../api.ts";
import { setPassword } from "../session.ts";
import { addToast, useStore } from "../store.ts";

/** Shown while no password is set (auth disabled). */
export function PasswordBanner() {
  const settings = useStore((s) => s.settings);
  const session = useStore((s) => s.session);
  const [open, setOpen] = useState(false);
  const [pw, setPw] = useState("");
  const [pw2, setPw2] = useState("");
  const [error, setError] = useState<string | undefined>();

  const noPassword = settings ? !settings.auth.hasPassword : session !== undefined && !session.authRequired;
  // its height, so toasts stay below the Now bar it pushes down
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const root = document.documentElement.style;
    const ro = new ResizeObserver(() => root.setProperty("--banner-h", `${el.offsetHeight}px`));
    ro.observe(el);
    return () => {
      ro.disconnect();
      root.removeProperty("--banner-h");
    };
  }, [noPassword]);
  if (!noPassword) return null;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (pw !== pw2) return setError("Passwords do not match");
    try {
      await setPassword(pw);
      addToast({ level: "success", title: "Password set", body: undefined });
      setPw("");
      setPw2("");
      setOpen(false);
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  return (
    <div ref={box} className="banner banner-warn" role="alert">
      <div className="banner-row">
        <strong>No password set — anyone on the tailnet can control the machine</strong>
        <button onClick={() => setOpen(!open)}>{open ? "Cancel" : "Set password"}</button>
      </div>
      {open && (
        <form className="banner-form" onSubmit={(e) => void submit(e)}>
          <input type="password" autoComplete="new-password" placeholder="New password (8+ characters)" value={pw} onChange={(e) => setPw(e.target.value)} />
          <input type="password" autoComplete="new-password" placeholder="Repeat password" value={pw2} onChange={(e) => setPw2(e.target.value)} />
          <button className="active" type="submit" disabled={pw.length === 0}>Save</button>
          {error && <div className="bad small">{error}</div>}
        </form>
      )}
    </div>
  );
}
