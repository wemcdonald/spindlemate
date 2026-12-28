import { useEffect, useRef, useState } from "react";
import type { AiLock } from "@spindlemate/protocol";
import { useProjectStore } from "../../projectStore.ts";
import { send } from "../../ws.ts";
import "./run.css";

/** Name of an AI holder worth flagging (another agent); undefined when it's ours or nobody. */
function foreignHolder(lock: AiLock | undefined, openPartId: string | undefined): string | undefined {
  const h = lock?.holder;
  if (!h) return undefined;
  if (h.kind === "mcp") return h.name;
  if (h.kind === "part_agent" && h.partId !== openPartId) return h.name;
  return undefined;
}

export function PartPicker() {
  const parts = useProjectStore((s) => s.parts);
  const openPartId = useProjectStore((s) => s.openPartId);
  const part = useProjectStore((s) => s.part);
  const lock = useProjectStore((s) => s.aiLock);
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<"menu" | "new" | "import">("menu");
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [branch, setBranch] = useState("");
  const root = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    send({ type: "partsList" });
    const onDown = (e: MouseEvent) => {
      if (root.current && !root.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const close = () => {
    setOpen(false);
    setMode("menu");
  };
  const currentName = part?.name ?? parts.find((p) => p.id === openPartId)?.name;
  const recent = [...parts].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 8);
  const holder = foreignHolder(lock, openPartId);

  return (
    <div className="rn-picker" ref={root}>
      <button className={`rn-picker-btn${openPartId ? "" : " none"}`} onClick={() => setOpen(!open)} aria-haspopup="menu" aria-expanded={open} title="Open, create or import a part">
        <span className="rn-picker-ico" aria-hidden>
          ◩
        </span>
        <span className="rn-picker-name">{openPartId ? (currentName ?? "Loading…") : "No project"}</span>
        <span className="rn-picker-caret" aria-hidden>
          ▾
        </span>
      </button>
      {holder && (
        <span className="rn-ailock" title="Another AI agent holds the hardware lock">
          AI · {holder}
        </span>
      )}

      {open && (
        <div className="rn-menu" role="menu">
          {mode === "menu" && (
            <>
              <div className="rn-lbl rn-menu-h">Recent parts</div>
              {recent.length === 0 && <div className="rn-faint rn-menu-empty">No parts yet</div>}
              {recent.map((p) => (
                <button
                  key={p.id}
                  role="menuitem"
                  className={`rn-menu-item${p.id === openPartId ? " cur" : ""}`}
                  onClick={() => {
                    send({ type: "partOpen", partId: p.id });
                    close();
                  }}
                >
                  <span>{p.name}</span>
                  <span className="rn-faint mono">{p.origin.kind === "git" ? "git" : "local"}</span>
                </button>
              ))}
              <div className="rn-menu-sep" />
              <button role="menuitem" className="rn-menu-item" onClick={() => setMode("new")}>
                New local part…
              </button>
              <button role="menuitem" className="rn-menu-item" onClick={() => setMode("import")}>
                Import from git…
              </button>
              {openPartId && (
                <>
                  <div className="rn-menu-sep" />
                  <button
                    role="menuitem"
                    className="rn-menu-item"
                    onClick={() => {
                      send({ type: "partOpen", partId: undefined });
                      close();
                    }}
                  >
                    <span>Close project</span>
                    <span className="rn-faint">→ controller agent</span>
                  </button>
                </>
              )}
            </>
          )}

          {mode === "new" && (
            <form
              className="rn-menu-form"
              onSubmit={(e) => {
                e.preventDefault();
                const n = name.trim();
                if (!n) return;
                send({ type: "partCreate", name: n });
                setName("");
                close();
              }}
            >
              <div className="rn-lbl">New local part</div>
              <input className="rn-in" autoFocus placeholder="Part name" value={name} onChange={(e) => setName(e.target.value)} />
              <div className="rn-actions">
                <button type="button" onClick={() => setMode("menu")}>
                  Back
                </button>
                <button className="rn-primary" type="submit" disabled={name.trim() === ""}>
                  Create
                </button>
              </div>
            </form>
          )}

          {mode === "import" && (
            <form
              className="rn-menu-form"
              onSubmit={(e) => {
                e.preventDefault();
                const u = url.trim();
                if (!u) return;
                send({ type: "partImport", url: u, branch: branch.trim() === "" ? undefined : branch.trim() });
                setUrl("");
                setBranch("");
                close();
              }}
            >
              <div className="rn-lbl">Import from git</div>
              <input className="rn-in mono" autoFocus placeholder="Repository URL or path" value={url} onChange={(e) => setUrl(e.target.value)} />
              <input className="rn-in mono" placeholder="Branch (default)" value={branch} onChange={(e) => setBranch(e.target.value)} />
              <div className="rn-actions">
                <button type="button" onClick={() => setMode("menu")}>
                  Back
                </button>
                <button className="rn-primary" type="submit" disabled={url.trim() === ""}>
                  Import
                </button>
              </div>
            </form>
          )}
        </div>
      )}
    </div>
  );
}
