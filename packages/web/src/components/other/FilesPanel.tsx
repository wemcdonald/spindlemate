import { StockChips } from "../tools/StockChips.tsx";
import { useEffect, useRef, useState } from "react";
import type { LibraryFile } from "@spindlemate/protocol";
import { useStore } from "../../store.ts";
import { useUi } from "../../ui.ts";
import { send } from "../../ws.ts";
import { useRunBlock } from "../../gate.ts";
import { fmtSize, hm, RO_TIP } from "../../util.ts";
import { RunFileButton } from "../job/RunFile.tsx";

const ROOT = "/sd/gcodes";
const ACCEPT = ".nc,.gcode,.ngc,.tap,.cnc,.txt";

function fmtDate(m: string): string {
  return m.length === 14 ? `${m.slice(0, 4)}-${m.slice(4, 6)}-${m.slice(6, 8)} ${m.slice(8, 10)}:${m.slice(10, 12)}` : m;
}
const fmtAdded = (ms: number): string => new Date(ms).toLocaleString([], { dateStyle: "short", timeStyle: "short" });

/** Inline two-step confirm button. */
function ConfirmButton(props: { label: string; id: string; disabled: boolean; title: string | undefined; onConfirm: () => void }) {
  const [asking, setAsking] = useState(false);
  if (!asking) {
    return (
      <button disabled={props.disabled} title={props.title} onClick={() => setAsking(true)}>
        {props.label}
      </button>
    );
  }
  return (
    <span className="confirm">
      <span className="dim small">{props.label}?</span>
      <button
        className="danger"
        onClick={() => {
          setAsking(false);
          props.onConfirm();
        }}
      >
        Yes
      </button>
      <button onClick={() => setAsking(false)}>No</button>
    </span>
  );
}

interface UploadItem {
  key: number;
  name: string;
  pct: number;
  error: string | undefined;
}

function uploadFile(file: File, onProgress: (pct: number) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", "/api/files");
    xhr.setRequestHeader("Content-Type", "application/octet-stream");
    xhr.setRequestHeader("x-filename", encodeURIComponent(file.name));
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress((e.loaded / e.total) * 100);
    };
    xhr.onload = () => (xhr.status >= 200 && xhr.status < 300 ? resolve() : reject(new Error(`HTTP ${xhr.status} ${xhr.responseText.slice(0, 120)}`)));
    xhr.onerror = () => reject(new Error("network error"));
    xhr.send(file);
  });
}

function statsView(f: LibraryFile) {
  const s = f.stats;
  if (!s) return <div className="dim small">No analysis available</div>;
  const b = s.bounds;
  const size = b ? `${(b.max.x - b.min.x).toFixed(1)} × ${(b.max.y - b.min.y).toFixed(1)} × ${(b.max.z - b.min.z).toFixed(1)} mm` : "n/a";
  return (
    <div className="small stat-row">
      <span title="Estimated run time (h:mm)">⏱ {hm(s.estimatedSec)}</span>
      <span title="Tools used">{s.tools.length ? s.tools.map((t) => `T${t}`).join(" ") : "no tools"}</span>
      <StockChips tools={s.headerTools} summary />
      <span title="Work-coordinate bounds size X × Y × Z">{size}</span>
      <span title="Work coordinate systems used">{s.wcs.join(" ") || "-"}</span>
      <span title="Maximum spindle speed">S{s.spindleMax}</span>
      {(s.warnings > 0 || s.errors > 0) && (
        <span
          className={s.errors > 0 ? "bad" : "warnx"}
          title={`${s.warnings} warning(s) and ${s.errors} error(s) found while interpreting ${s.lines} lines. Open the preview to inspect the toolpath.`}
        >
          {s.warnings} warn / {s.errors} err
        </span>
      )}
    </div>
  );
}

export function showOnBed(id: string): void {
  useStore.setState({ previewId: id });
  useUi.setState((s) => ({ layers: { ...s.layers, toolpath: true }, mobile: s.mobile === "more" ? "bed" : s.mobile }));
}

function LibraryTab() {
  const { library, previewId } = useStore();
  const [uploads, setUploads] = useState<UploadItem[]>([]);
  const [drag, setDrag] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const seq = useRef(0);

  const upload = async (files: FileList | File[]) => {
    for (const file of Array.from(files)) {
      const key = ++seq.current;
      const patch = (p: Partial<UploadItem>) => setUploads((u) => u.map((x) => (x.key === key ? { ...x, ...p } : x)));
      setUploads((u) => [...u, { key, name: file.name, pct: 0, error: undefined }]);
      try {
        await uploadFile(file, (pct) => patch({ pct }));
        setUploads((u) => u.filter((x) => x.key !== key));
      } catch (e) {
        patch({ error: e instanceof Error ? e.message : String(e) });
      }
    }
  };

  // first run: the drop zone itself explains what the library is for
  const empty = library.length === 0 && uploads.length === 0;
  return (
    <>
      <div
        className={`dropzone ${drag ? "over" : ""} ${empty ? "teach" : ""}`}
        onDragOver={(e) => {
          e.preventDefault();
          setDrag(true);
        }}
        onDragLeave={() => setDrag(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDrag(false);
          void upload(e.dataTransfer.files);
        }}
      >
        {empty ? (
          <>
            <b>No files yet</b>
            <p>Drag G-code files here, or choose them. They stay on this controller: show one on the bed to check its toolpath, then Run it.</p>
            <button className="primary small" title="Pick G-code files to add to the library" onClick={() => input.current?.click()}>
              Choose files
            </button>
          </>
        ) : (
          <>
            <span className="dim">Drop G-code here or</span>
            <button title="Pick G-code files to add to the library" onClick={() => input.current?.click()}>Choose files</button>
          </>
        )}
        <input ref={input} type="file" accept={ACCEPT} multiple hidden onChange={(e) => {
          if (e.target.files) void upload(e.target.files);
          e.target.value = "";
        }} />
      </div>
      {uploads.map((u) => (
        <div key={u.key} className="upl">
          <div className="small">{u.name} {u.error ? <span className="bad">{u.error}</span> : `${u.pct.toFixed(0)}%`}</div>
          <div className="bar"><div style={{ width: `${u.pct}%` }} className={u.error ? "err" : ""} /></div>
          {u.error && <button className="small" onClick={() => setUploads((x) => x.filter((i) => i.key !== u.key))}>Dismiss</button>}
        </div>
      ))}
      <div className="filelist">
        {library.map((f) => (
          <div key={f.id} className={`fileitem ${previewId === f.id ? "sel" : ""}`}>
            <div className="fi-head">
              <strong className="fname">{f.name}</strong>
              <span className="dim small">{fmtSize(f.size)} · {fmtAdded(f.addedAt)}</span>
            </div>
            {statsView(f)}
            <div className="btnrow tight">
              <button className={previewId === f.id ? "on" : ""} title="Draw this file's toolpath on the bed (does not run it)" onClick={() => showOnBed(f.id)}>{previewId === f.id ? "On bed" : "Show on bed"}</button>
              <RunFileButton file={f} />
              <ConfirmButton
                label="Delete"
                id={f.id}
                disabled={false}
                title={undefined}
                onConfirm={() => {
                  if (previewId === f.id) useStore.setState({ previewId: undefined });
                  send({ type: "deleteLibraryFile", id: f.id });
                }}
              />
            </div>
          </div>
        ))}
      </div>
    </>
  );
}

function SdTab() {
  const { files, filesDir, link, readOnly } = useStore();
  const block = useRunBlock();
  const list = (dir: string) => send({ type: "listFiles", dir });
  const up = filesDir.replace(/\/[^/]+\/?$/, "") || "/";
  const canUp = filesDir !== ROOT && filesDir.startsWith(ROOT);
  const full = (name: string) => `${filesDir.replace(/\/$/, "")}/${name}`;
  return (
    <>
      <div className="btnrow tight">
        <span className="dim fname">{filesDir}</span>
        <button disabled={link !== "open"} title="Re-read the SD card folder listing" onClick={() => list(filesDir)}>Refresh</button>
      </div>
      <div className="filelist">
        {canUp && <div className="fileitem dir" onClick={() => list(up)}>..</div>}
        {files?.map((f) =>
          f.isDir ? (
            <div key={f.name} className="fileitem dir" onClick={() => list(full(f.name))}>{f.name}/</div>
          ) : (
            <div key={f.name} className="fileitem">
              <div className="fi-head">
                <strong className="fname">{f.name}</strong>
                <span className="dim small">{fmtSize(f.size)} · {fmtDate(f.modified)}</span>
              </div>
              <div className="btnrow tight">
                <button disabled={block !== undefined} title={block ?? "Run this file from the machine's SD card"} onClick={() => send({ type: "runSdFile", path: full(f.name) })}>Run</button>
                <ConfirmButton
                  label="Delete"
                  id={f.name}
                  disabled={readOnly}
                  title={readOnly ? RO_TIP : undefined}
                  onConfirm={() => {
                    send({ type: "deleteSdFile", path: full(f.name) });
                    setTimeout(() => list(filesDir), 800);
                  }}
                />
              </div>
            </div>
          ),
        )}
        {files?.length === 0 && <div className="dim">Empty</div>}
        {files === undefined && <div className="dim">Not loaded</div>}
      </div>
    </>
  );
}

export function FilesPanel() {
  const { link } = useStore();
  const [tab, setTab] = useState<"library" | "sd">("library");
  useEffect(() => {
    if (link === "open") send({ type: "listFiles", dir: ROOT });
  }, [link]);
  return (
    <div className="tab-pad files">
      <div className="seg files-seg" role="tablist" aria-label="File source">
        <button role="tab" aria-selected={tab === "library"} title="Files stored on this controller" className={tab === "library" ? "on" : ""} onClick={() => setTab("library")}>Library</button>
        <button role="tab" aria-selected={tab === "sd"} title="Files stored on the machine's SD card" className={tab === "sd" ? "on" : ""} onClick={() => setTab("sd")}>Machine SD</button>
      </div>
      {tab === "library" ? <LibraryTab /> : <SdTab />}
    </div>
  );
}
