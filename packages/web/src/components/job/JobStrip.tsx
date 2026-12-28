import { StockChips } from "../tools/StockChips.tsx";
import { useEffect } from "react";
import { workOriginName, type LibraryFile, type Process, type Run, type WcsName } from "@spindlemate/protocol";
import { useNow } from "../../live.ts";
import { useActiveRun, useProjectStore } from "../../projectStore.ts";
import { useStore } from "../../store.ts";
import { openPartView, openTab, setPartDrawer, useUi } from "../../ui.ts";
import { send } from "../../ws.ts";
import { PartView } from "../part/PartView.tsx";
import { Icon } from "../shell/icons.tsx";
import { useEscape } from "../shell/Popover.tsx";
import { currentPiece, fmtMinutes, jobProgress, loadedFile, nextHumanStep, setupPills, toolsText, type Loaded, type NextHuman } from "./jobInfo.ts";
import { PartMenu } from "./PartMenu.tsx";
import { RunFileButton, useTravelCheck } from "./RunFile.tsx";
import { travelChip } from "./travel.ts";
import { JobModes } from "../instrument/Helpers.tsx";

export function FileIcon() {
  return (
    <svg className="ico job-file-ico" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <path d="M14 3H6a1 1 0 00-1 1v16a1 1 0 001 1h12a1 1 0 001-1V8z" />
      <path d="M14 3v5h5" />
    </svg>
  );
}

export function useLoaded(): Loaded | undefined {
  const job = useStore((s) => s.job);
  const previewId = useStore((s) => s.previewId);
  const library = useStore((s) => s.library);
  return loadedFile(job, previewId, library);
}

const isWorkOrigin = (w: string): w is WcsName => /^G5[4-9](\.[1-3])?$/.test(w);

/** Tools, work origins, time and the travel check for a file. */
export function FileChips({ file }: { file: LibraryFile }) {
  const activeWcs = useStore((s) => s.activeWcs) ?? "G54";
  const check = useTravelCheck(file);
  const s = file.stats;
  if (!s) {
    return (
      <span className="chip" title="The controller couldn't analyse this file">
        no analysis
      </span>
    );
  }
  const tools = toolsText(s.tools);
  const wcs = (s.wcs.length > 0 ? s.wcs : [activeWcs]).map((w) => (isWorkOrigin(w) ? workOriginName(w) : w)).join(" · ");
  const travel = travelChip(check);
  return (
    <>
      {s.headerTools && s.headerTools.length > 0 ? (
        <StockChips tools={s.headerTools} />
      ) : (
        <span className="chip" title={tools ? "Tools the file uses (its header doesn't say which cutters)" : "The file doesn't change tools: it cuts with the tool in the spindle"}>
          {tools ?? "current tool"}
        </span>
      )}
      <span className="chip wcs-chip" title={s.wcs.length > 0 ? `Work origins the file selects: ${s.wcs.join(", ")}` : `The file doesn't select a work origin, so it runs in the active one (${activeWcs})`}>
        {wcs}
      </span>
      {s.estimatedSec > 0 && (
        <span className="chip" title="Estimated run time">
          {fmtMinutes(s.estimatedSec)}
        </span>
      )}
      {travel && (
        <span className={`chip travel ${travel.tone}`} title={travel.title}>
          {travel.text}
        </span>
      )}
    </>
  );
}

function JobRunning({ loaded }: { loaded: Loaded }) {
  const job = useStore((s) => s.job);
  const status = useStore((s) => s.status);
  const off = useStore((s) => s.link !== "open" || s.readOnly);
  const p = jobProgress(job, status);
  const paused = job.phase === "paused" || job.phase === "toolchange";
  const left = p.remainingSec !== undefined ? `${fmtMinutes(p.remainingSec).replace("~", "")} left` : undefined;
  return (
    <>
      <span className={`chip ${paused ? "warn" : "run"}`}>{job.phase === "toolchange" ? "tool change" : paused ? "paused" : job.phase === "running" ? "running" : job.phase}</span>
      {p.label && <b className="job-pct mono">{p.label}</b>}
      {left && <span className="dim small nowrap">{left}</span>}
      <div className="sp" />
      {paused ? (
        <button className="primary" disabled={off} title={off ? "Not connected" : job.phase === "toolchange" ? "Tool is in: measure it and continue the job (M490.2)" : "Resume the job"} onClick={() => send(job.phase === "toolchange" ? { type: "toolContinue" } : { type: "jobResume" })}>
          {job.phase === "toolchange" ? "Continue" : "Resume"}
        </button>
      ) : (
        <button disabled={off || job.phase !== "running"} title={off ? "Not connected" : "Pause the job (feed hold at the next safe point)"} onClick={() => send({ type: "jobPause" })}>
          <Icon.hold /> Pause
        </button>
      )}
      <i className="job-bar" style={{ width: `${p.pct}%` }} aria-hidden="true" />
      <span className="sr-only">{loaded.name} {p.label}</span>
    </>
  );
}

/** Plain jobs (M1): the file, its preflight chips and Run; progress while it runs; or how to load one. */
function PlainStrip() {
  const loaded = useLoaded();
  const hasParts = useProjectStore((s) => s.parts.length > 0);
  if (!loaded) {
    return (
      <div className="job-strip empty" role="region" aria-label="Job">
        <FileIcon />
        <b className="job-none">No file loaded</b>
        <span className="dim small">
          <button className="link" onClick={() => openTab("files")}>
            pick one in Files
          </button>{" "}
          or drop G-code there
        </span>
        <div className="sp" />
        <PartMenu className="ghost" />
      </div>
    );
  }
  return (
    <div className={`job-strip ${loaded.active ? "is-active" : ""}`} role="region" aria-label="Job">
      <FileIcon />
      <b className="job-name mono" title={loaded.name}>
        {loaded.name}
      </b>
      {loaded.active ? (
        <JobRunning loaded={loaded} />
      ) : (
        <>
          {loaded.file && <FileChips file={loaded.file} />}
          <div className="sp" />
          <JobModes />
          {hasParts && <PartMenu label="Parts" className="ghost" />}
          {loaded.file && <RunFileButton file={loaded.file} label="Run ▶" className="job-run" />}
        </>
      )}
    </div>
  );
}

export function YouNext({ next }: { next: NextHuman }) {
  const when = next.now ? "You now" : `You next${next.inMs !== undefined ? ` · ${fmtMinutes(next.inMs / 1000)}` : ""}`;
  return (
    <div className={`job-next ${next.now ? "now" : ""}`} title={`${when}: ${next.title}`}>
      <small>{when}</small>
      <b>{next.title}</b>
    </div>
  );
}

function RunBits({ run, process }: { run: Run; process: Process | undefined }) {
  const requests = useProjectStore((s) => s.humanRequests);
  const now = useNow();
  const piece = currentPiece(run);
  const pills = process ? setupPills(run, process) : [];
  // the ticker re-renders this every 250 ms; minutes are plenty
  const next = nextHumanStep(run, process, requests, Math.floor(now / 30000) * 30000);
  return (
    <>
      <div className="job-piece mono" title={`Piece ${piece} of ${run.quantity}`}>
        {piece}
        <small> / {run.quantity}</small>
      </div>
      <div className="job-setups">
        {pills.map((p) => (
          <span key={p.id} className={`setpill ${p.state}`} title={p.state === "done" ? `${p.label}: done` : p.state === "current" ? `${p.label}: in progress` : p.label}>
            {p.label}
            {p.state === "done" ? " ✓" : ""}
          </span>
        ))}
      </div>
      <div className="sp" />
      {next && <YouNext next={next} />}
    </>
  );
}

/** A Part is open (M2): name, run and piece, setups, the person's next step; expands into the drawer. */
function PartStrip({ partId }: { partId: string }) {
  const name = useProjectStore((s) => s.part?.name ?? s.parts.find((p) => p.id === partId)?.name);
  const active = useActiveRun();
  const run = active?.partId === partId ? active : undefined;
  const process = useProjectStore((s) => (run ? s.processes[run.processId] : undefined));
  const drawer = useUi((s) => s.partDrawer);
  const sub = run ? `Run · ${run.quantity} piece${run.quantity === 1 ? "" : "s"}${run.status === "paused" ? " · paused" : ""}` : "No run yet";
  return (
    <div className="job-strip part" role="region" aria-label="Part">
      <button
        className="ghost job-expand"
        aria-expanded={drawer}
        aria-label={drawer ? "Collapse the Part view" : "Expand the Part view"}
        title={drawer ? "Collapse" : "Show the Part: steps, setups and runs"}
        onClick={() => setPartDrawer(!drawer)}
      >
        <Icon.collapseDown />
      </button>
      <button className="job-pname" onClick={() => setPartDrawer(!drawer)} title="Show the Part">
        <b>{name ?? "Loading…"}</b>
        <span>{sub}</span>
      </button>
      {run ? (
        <RunBits run={run} process={process} />
      ) : (
        <>
          <div className="sp" />
          {!drawer && (
            <button className="small" onClick={() => setPartDrawer(true)}>
              Open the Part
            </button>
          )}
        </>
      )}
      <button
        className="ghost job-close"
        aria-label="Close the Part"
        title="Close the Part (back to plain files)"
        onClick={() => {
          setPartDrawer(false);
          send({ type: "partOpen", partId: undefined });
        }}
      >
        <Icon.close />
      </button>
    </div>
  );
}

/** Always-visible strip above the bed: the loaded file (plain jobs) or the open Part. */
export function JobStrip() {
  const partId = useProjectStore((s) => s.openPartId);
  const drawer = useUi((s) => s.partDrawer);
  useEffect(() => {
    if (partId === undefined && drawer) setPartDrawer(false);
  }, [partId, drawer]);
  return partId !== undefined ? <PartStrip partId={partId} /> : <PlainStrip />;
}

/** The expanded strip: an overlay over the top of the bed with the Part view. */
export function PartDrawer() {
  const open = useUi((s) => s.partDrawer);
  const partOpen = useProjectStore((s) => s.openPartId !== undefined);
  const shown = open && partOpen;
  // a section asked for elsewhere (Steps, after saving a draft): remount on each ask
  const ps = useUi((s) => s.partSection);
  useEscape(shown, () => setPartDrawer(false));
  if (!shown) return null;
  return (
    <div className="part-drawer" role="region" aria-label="Part view">
      <div className="drawer-body">
        <PartView key={ps?.n ?? 0} section={ps?.section} />
      </div>
      <button className="drawer-close" aria-label="Collapse the Part view" title="Collapse (Esc)" onClick={() => setPartDrawer(false)}>
        <Icon.collapseDown />
        Collapse
      </button>
    </div>
  );
}

/** Phone: the strip as a compact card at the top of the Machine and Bed sections. */
export function JobCard() {
  const partId = useProjectStore((s) => s.openPartId);
  const name = useProjectStore((s) => s.part?.name ?? s.parts.find((p) => p.id === partId)?.name);
  const active = useActiveRun();
  const run = partId !== undefined && active?.partId === partId ? active : undefined;
  const process = useProjectStore((s) => (run ? s.processes[run.processId] : undefined));
  const requests = useProjectStore((s) => s.humanRequests);
  const loaded = useLoaded();
  const job = useStore((s) => s.job);
  const status = useStore((s) => s.status);
  if (partId !== undefined) {
    const next = run ? nextHumanStep(run, process, requests, Date.now()) : undefined;
    return (
      <button className="job-card part" onClick={openPartView} aria-label={`Part ${name ?? ""}: open`}>
        <span className="jc-main">
          <b>{name ?? "Part"}</b>
          {run ? <span className="mono"> · piece {currentPiece(run)}/{run.quantity}</span> : <span className="dim"> · no run yet</span>}
        </span>
        {next && (
          <span className={`jc-sub ${next.now ? "now" : ""}`}>
            {next.now ? "You now" : "You next"}: {next.title}
            {!next.now && next.inMs !== undefined ? ` · ${fmtMinutes(next.inMs / 1000)}` : ""}
          </span>
        )}
      </button>
    );
  }
  if (!loaded) {
    return (
      <button className="job-card empty" onClick={() => openTab("files")}>
        <span className="jc-main">
          <b>No file loaded</b>
        </span>
        <span className="jc-sub">Pick one in Files</span>
      </button>
    );
  }
  const p = loaded.active ? jobProgress(job, status) : undefined;
  return (
    <div className={`job-card ${loaded.active ? "is-active" : ""}`}>
      <span className="jc-main">
        <b className="mono">{loaded.name}</b>
      </span>
      {p ? (
        <span className="jc-sub">
          {job.phase} · {p.label}
          {p.remainingSec !== undefined ? ` · ${fmtMinutes(p.remainingSec).replace("~", "")} left` : ""}
        </span>
      ) : (
        <FileCardSub file={loaded.file} />
      )}
      {p && <i className="job-bar" style={{ width: `${p.pct}%` }} aria-hidden="true" />}
      {!loaded.active && loaded.file && <RunFileButton file={loaded.file} label="Run" className="small jc-run" />}
    </div>
  );
}

function FileCardSub({ file }: { file: LibraryFile | undefined }) {
  const check = useTravelCheck(file);
  const s = file?.stats;
  if (!s) return <span className="jc-sub">no analysis</span>;
  const travel = travelChip(check);
  return (
    <span className="jc-sub">
      {[toolsText(s.tools) ?? "current tool", s.wcs.join(" ") || undefined, fmtMinutes(s.estimatedSec) || undefined].filter(Boolean).join(" · ")}
      {travel && <span className={`jc-travel ${travel.tone}`}> · {travel.text}</span>}
    </span>
  );
}
