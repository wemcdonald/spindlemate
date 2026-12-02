import { useEffect, useRef, useState } from "react";
import { useProjectStore } from "../../projectStore.ts";
import { useStore } from "../../store.ts";
import { openConcept } from "../../ui.ts";
import { send } from "../../ws.ts";
import { Popover } from "../shell/Popover.tsx";

/** Open a recent Part, make a new one, or import one from git. The job strip's way into Parts. */
export function PartMenu({ label = "Open a Part…", className }: { label?: string; className?: string | undefined }) {
  const parts = useProjectStore((s) => s.parts);
  const openPartId = useProjectStore((s) => s.openPartId);
  const off = useStore((s) => s.link !== "open");
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<"menu" | "new" | "import">("menu");
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [branch, setBranch] = useState("");
  const btn = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (open) send({ type: "partsList" });
  }, [open]);

  const close = () => {
    setOpen(false);
    setMode("menu");
  };
  const recent = [...parts].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 8);

  return (
    <>
      <button ref={btn} className={`part-menu-btn ${className ?? ""}`} aria-haspopup="menu" aria-expanded={open} disabled={off} title={off ? "Not connected" : "Open, create or import a Part"} onClick={() => (open ? close() : setOpen(true))}>
        {label}
        <span className="caret" aria-hidden="true">▾</span>
      </button>
      <Popover anchor={btn} open={open} onClose={close} role={mode === "menu" ? "menu" : "dialog"} label="Parts" className="menu part-menu">
        {mode === "menu" && (
          <>
            <div className="menu-h lbl">Parts</div>
            {recent.length === 0 && <div className="menu-empty">No Parts yet. A Part keeps a job's files, setups and steps so you can make it again.</div>}
            {recent.map((p) => (
              <button
                key={p.id}
                role="menuitem"
                className={`menu-item ${p.id === openPartId ? "cur" : ""}`}
                onClick={() => {
                  send({ type: "partOpen", partId: p.id });
                  close();
                }}
              >
                <span>{p.name}</span>
                <span className="faint mono small">{p.origin.kind === "git" ? "git" : "local"}</span>
              </button>
            ))}
            <div className="menu-sep" />
            <button role="menuitem" className="menu-item" onClick={() => setMode("new")}>
              New Part…
            </button>
            <button role="menuitem" className="menu-item" onClick={() => setMode("import")}>
              Import from git…
            </button>
            <button
              role="menuitem"
              className="menu-item faint"
              onClick={() => {
                openConcept();
                close();
              }}
            >
              What's a Part?
            </button>
          </>
        )}

        {mode === "new" && (
          <form
            className="menu-form"
            onSubmit={(e) => {
              e.preventDefault();
              const n = name.trim();
              if (!n) return;
              send({ type: "partCreate", name: n });
              setName("");
              close();
            }}
          >
            <div className="menu-h lbl">New Part</div>
            <input autoFocus aria-label="Part name" placeholder="Part name" value={name} onChange={(e) => setName(e.target.value)} />
            <div className="btnrow tight">
              <button type="button" className="small" onClick={() => setMode("menu")}>
                Back
              </button>
              <div className="sp" />
              <button className="primary small" type="submit" disabled={name.trim() === ""}>
                Create
              </button>
            </div>
          </form>
        )}

        {mode === "import" && (
          <form
            className="menu-form"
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
            <div className="menu-h lbl">Import from git</div>
            <input className="mono" autoFocus aria-label="Repository URL or path" placeholder="Repository URL or path" value={url} onChange={(e) => setUrl(e.target.value)} />
            <input className="mono" aria-label="Branch" placeholder="Branch (default)" value={branch} onChange={(e) => setBranch(e.target.value)} />
            <div className="btnrow tight">
              <button type="button" className="small" onClick={() => setMode("menu")}>
                Back
              </button>
              <div className="sp" />
              <button className="primary small" type="submit" disabled={url.trim() === ""}>
                Import
              </button>
            </div>
          </form>
        )}
      </Popover>
    </>
  );
}
