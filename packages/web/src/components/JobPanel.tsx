import { useState } from "react";
import { useStore } from "../store.ts";
import { send } from "../ws.ts";
import { hms, RO_TIP } from "../util.ts";

export function JobPanel() {
  const { job, status, readOnly, link } = useStore();
  const [confirmAbort, setConfirmAbort] = useState(false);
  if (job.phase === "idle") return null;
  const live = job.phase === "running" || job.phase === "paused" || job.phase === "toolchange";
  const off = readOnly || link !== "open";
  const tip = readOnly ? RO_TIP : undefined;
  const p = status?.progress;
  const pct = p ? Math.min(100, Math.max(0, p.percent)) : 0;
  const remaining = p && p.percent > 0 ? (p.elapsedSec * (100 - p.percent)) / p.percent : undefined;
  const upPct = job.upload && job.upload.total > 0 ? (job.upload.sent / job.upload.total) * 100 : 0;
  const cur = status?.tool?.number;
  const target = status?.tool?.extra[0];
  return (
    <section className="panel job">
      <header className="panel-head">
        <span>Job</span>
        <span className={`chip job-${job.phase}`}>{job.phase}</span>
      </header>
      <div className="panel-body">
        {job.phase === "toolchange" && (
          <div className="toolbanner" role="alert">
            Tool change: install tool T{target ?? cur ?? "?"} then continue on the machine
            {target !== undefined && cur !== undefined && target !== cur && (
              <div className="small">Current T{cur}, target T{target}</div>
            )}
          </div>
        )}
        {job.path && <div className="fname dim">{job.path}</div>}
        {job.phase === "uploading" && job.upload && (
          <div className="progress">
            <div className="bar"><div style={{ width: `${upPct}%` }} /></div>
            <div className="dim small">Uploading {upPct.toFixed(0)}% ({job.upload.sent} / {job.upload.total} bytes)</div>
          </div>
        )}
        {live && p && (
          <div className="progress">
            <div className="bar"><div style={{ width: `${pct}%` }} /></div>
            <div className="dim small">
              {pct.toFixed(0)}% · line {p.lines} · elapsed {hms(p.elapsedSec)}
              {remaining !== undefined && ` · remaining ~${hms(remaining)}`}
            </div>
          </div>
        )}
        {job.message && <div className="small">{job.message}</div>}
        {live && (
          <div className="btnrow">
            <button disabled={off || job.phase === "paused"} title={tip} onClick={() => send({ type: "jobPause" })}>Pause</button>
            <button disabled={off || job.phase !== "paused"} title={tip} onClick={() => send({ type: "jobResume" })}>Resume</button>
            {confirmAbort ? (
              <span className="confirm">
                <span className="dim small">Abort job?</span>
                <button className="danger" onClick={() => { setConfirmAbort(false); send({ type: "jobAbort" }); }}>Yes, abort</button>
                <button onClick={() => setConfirmAbort(false)}>No</button>
              </span>
            ) : (
              <button disabled={off} title={tip} onClick={() => setConfirmAbort(true)}>Abort</button>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
