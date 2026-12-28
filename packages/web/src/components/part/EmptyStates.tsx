import { useState } from "react";
import type { PartDetail } from "@spindlemate/protocol";
import { useProjectStore } from "../../projectStore.ts";
import { openConcept } from "../../ui.ts";
import { send } from "../../ws.ts";
import { requestDraft, useDraftRequest } from "./draftRequest.ts";
import { startScratch } from "./editorStore.ts";

/** Import a Part from a git URL or a folder path on the controller (the picker's import, reused). */
export function ImportForm({ onDone, autoFocus = true }: { onDone?: (sent: boolean) => void; autoFocus?: boolean }) {
  const [url, setUrl] = useState("");
  const [branch, setBranch] = useState("");
  return (
    <form
      className="pv-import"
      onSubmit={(e) => {
        e.preventDefault();
        const u = url.trim();
        if (!u) return;
        send({ type: "partImport", url: u, branch: branch.trim() === "" ? undefined : branch.trim() });
        setUrl("");
        setBranch("");
        onDone?.(true);
      }}
    >
      <label className="pv-field pv-grow">
        <span className="lbl">Git URL or folder</span>
        <input className="pv-in mono" autoFocus={autoFocus} placeholder="github.com/you/motor-mount or /srv/parts/bracket" value={url} onChange={(e) => setUrl(e.target.value)} />
      </label>
      <label className="pv-field pv-branch">
        <span className="lbl">Branch</span>
        <input className="pv-in mono" placeholder="default" value={branch} onChange={(e) => setBranch(e.target.value)} />
      </label>
      <div className="pv-import-acts">
        {onDone && (
          <button type="button" className="ghost" onClick={() => onDone(false)}>
            Cancel
          </button>
        )}
        <button className="primary" type="submit" disabled={url.trim() === ""}>
          Open
        </button>
      </div>
      <p className="pv-note">The controller copies it into its own git repo and keeps your files as they are. Its own edits go on a <span className="mono">controller</span> branch.</p>
    </form>
  );
}

function DraftStatus({ kind }: { kind: "draftFromSession" | "draftFromPart" }) {
  const pending = useDraftRequest((s) => s.pending);
  const error = useDraftRequest((s) => s.error);
  if (pending?.kind === kind) return <p className="pv-status" role="status">Reading {kind === "draftFromSession" ? "today's session" : "the Part's files"}… the draft opens when it's ready.</p>;
  if (error && !pending) return <p className="pv-status bad" role="alert">{error}</p>;
  return null;
}

/** No Part open: what a Part is, why you'd want one, and three ways in. */
export function NoPart() {
  const parts = useProjectStore((s) => s.parts);
  const pending = useDraftRequest((s) => s.pending);
  const [mode, setMode] = useState<"none" | "import" | "new">("none");
  const [name, setName] = useState("");
  const recent = [...parts].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 5);
  return (
    <div className="pv-empty pv-empty-big">
      <PartGlyph />
      <h3>Make the same part more than once?</h3>
      <p>
        A Part keeps the files, how the stock is held, and the steps between files (probing, measuring, offsets), so the controller can walk you through them and do the arithmetic.
      </p>
      <div className="pv-acts">
        <button className="primary" disabled={pending !== undefined} onClick={() => requestDraft({ type: "draftFromSession", from: undefined, to: undefined })}>
          Make one from today's session
        </button>
        <button aria-expanded={mode === "import"} onClick={() => setMode(mode === "import" ? "none" : "import")}>
          Open a folder or repo
        </button>
        <button className="link" onClick={() => openConcept()}>
          What's a Part?
        </button>
      </div>
      <DraftStatus kind="draftFromSession" />
      {mode === "import" && <ImportForm onDone={() => setMode("none")} />}
      {recent.length > 0 && (
        <div className="pv-recent">
          <span className="lbl">Or open one</span>
          <div className="pv-recent-list">
            {recent.map((p) => (
              <button key={p.id} className="pv-recent-item" onClick={() => send({ type: "partOpen", partId: p.id })}>
                <b>{p.name}</b>
                <span className="faint">{p.origin.kind === "git" ? "git" : "on this controller"}</span>
              </button>
            ))}
          </div>
        </div>
      )}
      <div className="pv-recent">
        {mode === "new" ? (
          <form
            className="pv-newpart"
            onSubmit={(e) => {
              e.preventDefault();
              const n = name.trim();
              if (!n) return;
              send({ type: "partCreate", name: n });
              setName("");
              setMode("none");
            }}
          >
            <input className="pv-in" autoFocus aria-label="Part name" placeholder="Part name, e.g. Motor mount plate" value={name} onChange={(e) => setName(e.target.value)} />
            <button type="button" className="ghost" onClick={() => setMode("none")}>
              Cancel
            </button>
            <button className="primary" type="submit" disabled={name.trim() === ""}>
              Create
            </button>
          </form>
        ) : (
          <button className="link" onClick={() => setMode("new")}>
            Start an empty Part instead
          </button>
        )}
      </div>
    </div>
  );
}

/** A Part with no process yet: the steps are the missing piece. */
export function NoProcess({ part, compact = false }: { part: PartDetail; compact?: boolean }) {
  const pending = useDraftRequest((s) => s.pending);
  const gcode = part.files.filter((f) => f.kind === "gcode").length;
  const docs = part.files.filter((f) => /(^|\/)readme(\.[a-z]+)?$/i.test(f.path)).length;
  const found = [gcode > 0 ? `${gcode} G-code file${gcode === 1 ? "" : "s"}` : undefined, docs > 0 ? "a README" : undefined].filter(Boolean).join(" and ");
  return (
    <div className={`pv-empty${compact ? " pv-empty-compact" : ""}`}>
      <h3>This Part has no steps yet</h3>
      <p>
        Steps are what happens around the files: clamp, probe, cut, measure, change an offset. The controller can draft them from {found ? `the ${found} in this Part` : "this Part's files"}; you check and change anything before
        it's saved to <span className="mono">{part.manifest.process ?? "process.yaml"}</span>.
      </p>
      <div className="pv-acts">
        <button className="primary" disabled={pending !== undefined} onClick={() => requestDraft({ type: "draftFromPart", partId: part.id })}>
          Draft steps from this Part's files
        </button>
        <button onClick={() => startScratch(part.id, part.name)}>Start from scratch</button>
        <button className="link" onClick={() => openConcept()}>
          What's a Part?
        </button>
      </div>
      <DraftStatus kind="draftFromPart" />
    </div>
  );
}

/** Small Part → Setups → Steps mark for the big empty state. */
function PartGlyph() {
  return (
    <svg className="pv-glyph" viewBox="0 0 120 44" aria-hidden>
      <rect x="1" y="12" width="30" height="20" rx="5" className="g-part" />
      <path d="M31 22h10" className="g-link" />
      <rect x="41" y="6" width="26" height="14" rx="4" className="g-setup" />
      <rect x="41" y="24" width="26" height="14" rx="4" className="g-setup" />
      <path d="M67 13h8M67 31h8" className="g-link" />
      {[0, 1, 2].map((i) => (
        <rect key={`a${i}`} x={75 + i * 15} y="8" width="11" height="10" rx="2.5" className="g-step" />
      ))}
      {[0, 1].map((i) => (
        <rect key={`b${i}`} x={75 + i * 15} y="26" width="11" height="10" rx="2.5" className="g-step" />
      ))}
    </svg>
  );
}
