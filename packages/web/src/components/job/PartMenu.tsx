import { useEffect, useRef, useState, type ReactNode } from "react";
import { useProjectStore } from "../../projectStore.ts";
import { useStore } from "../../store.ts";
import { openConcept, openPartView, setPartDrawer } from "../../ui.ts";
import { send } from "../../ws.ts";
import { requestDraft, useDraftRequest } from "../part/draftRequest.ts";
import { Popover } from "../shell/Popover.tsx";

/** What a Part is for, and the two ways to make one without writing anything. */
function Teach({ drafting, onSession, onImport }: { drafting: boolean; onSession: () => void; onImport: () => void }) {
  return (
    <div className="menu-teach">
      <b>Make the same part more than once?</b>
      <p>A Part keeps the files, how the stock is held and the steps between files, so the controller can walk you through each piece.</p>
      <div className="menu-teach-acts">
        <button role="menuitem" className="primary small" disabled={drafting} onClick={onSession}>
          Make one from today's session
        </button>
        <button role="menuitem" className="small" onClick={onImport}>
          Open a folder or repo
        </button>
      </div>
    </div>
  );
}

/**
 * The Now bar's way into Parts, and between them. With Parts, the list comes first and choosing one
 * opens it with its steps showing; what a Part is for, and the ways to make one, come after. With
 * none yet, that comes first. `children` replaces the button's label (the open Part's name).
 */
export function PartMenu({ label = "Open a Part…", title, className, children }: { label?: string; title?: string | undefined; className?: string | undefined; children?: ReactNode }) {
  const parts = useProjectStore((s) => s.parts);
  const openPartId = useProjectStore((s) => s.openPartId);
  const off = useStore((s) => s.link !== "open");
  const drafting = useDraftRequest((s) => s.pending !== undefined);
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

  const teach = (
    <Teach
      drafting={drafting}
      onSession={() => {
        close();
        requestDraft({ type: "draftFromSession", from: undefined, to: undefined });
      }}
      onImport={() => setMode("import")}
    />
  );

  return (
    <>
      <button ref={btn} className={`part-menu-btn ${className ?? ""}`} aria-haspopup="menu" aria-expanded={open} disabled={off} title={off ? "Not connected" : (title ?? "Open, create or import a Part")} onClick={() => (open ? close() : setOpen(true))}>
        {children ?? label}
        <span className="caret" aria-hidden="true">▾</span>
      </button>
      <Popover anchor={btn} open={open} onClose={close} role={mode === "menu" ? "menu" : "dialog"} label="Parts" className="menu part-menu">
        {mode === "menu" && (
          <>
            {recent.length === 0 && teach}
            <div className="menu-h lbl">Parts</div>
            {recent.length === 0 && <div className="menu-empty">No Parts yet.</div>}
            {recent.map((p) => (
              <button
                key={p.id}
                role="menuitem"
                className={`menu-item ${p.id === openPartId ? "cur" : ""}`}
                onClick={() => {
                  if (p.id !== openPartId) send({ type: "partOpen", partId: p.id });
                  openPartView();
                  close();
                }}
              >
                <span>{p.name}</span>
                <span className="faint mono small">{p.origin.kind === "git" ? "git" : "local"}</span>
              </button>
            ))}
            <div className="menu-sep" />
            {openPartId !== undefined && (
              <button
                role="menuitem"
                className="menu-item"
                title="Back to plain files. The Part and its run stay as they are."
                onClick={() => {
                  setPartDrawer(false);
                  send({ type: "partOpen", partId: undefined });
                  close();
                }}
              >
                Close this Part
              </button>
            )}
            <button role="menuitem" className="menu-item" onClick={() => setMode("new")}>
              New Part…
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
            {recent.length > 0 && teach}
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
            <div className="menu-h lbl">Open a folder or repo</div>
            <input className="mono" autoFocus aria-label="Repository URL or path" placeholder="Git URL or folder path" value={url} onChange={(e) => setUrl(e.target.value)} />
            <input className="mono" aria-label="Branch" placeholder="Branch (default)" value={branch} onChange={(e) => setBranch(e.target.value)} />
            <div className="btnrow tight">
              <button type="button" className="small" onClick={() => setMode("menu")}>
                Back
              </button>
              <div className="sp" />
              <button className="primary small" type="submit" disabled={url.trim() === ""}>
                Open
              </button>
            </div>
          </form>
        )}
      </Popover>
    </>
  );
}
