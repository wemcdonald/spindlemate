import { Component, lazy, Suspense, useState, type ReactNode } from "react";
import { MODEL_EXT, type PartDetail, type PartUpdates, type Process } from "@spindlemate/protocol";
import { chooseModel, setupForRun } from "../../bed/partContext.ts";
import { useActiveRun, useProjectStore } from "../../projectStore.ts";
import { useUi } from "../../ui.ts";
import { send } from "../../ws.ts";
import { Markdown } from "../copilot/Markdown.tsx";
import { fmtTime } from "../run/runUtil.ts";
import { SectionTitle, sizeStr } from "./bits.tsx";
import { NoProcess } from "./EmptyStates.tsx";
import { groupSteps } from "./stepModel.ts";
import "../run/run.css";

export type PartSection = "overview" | "steps" | "setups" | "runs";

function StepsSummary({ part, process, go }: { part: PartDetail; process: Process | undefined; go: (s: PartSection) => void }) {
  if (!process) return <NoProcess part={part} compact />;
  const groups = groupSteps(process).filter((g) => g.items.length > 0);
  return (
    <section className="pv-card pv-sum">
      <div className="pv-sum-h">
        <b>
          {process.ops.length} step{process.ops.length === 1 ? "" : "s"} in {process.setups.length} setup{process.setups.length === 1 ? "" : "s"}
        </b>
        <span className="faint mono">
          {part.manifest.process ?? "process.yaml"} · v{process.version}
        </span>
        <span className="sp" />
        <button className="small" onClick={() => go("steps")}>
          Edit steps
        </button>
        <button className="small primary" onClick={() => go("runs")}>
          Runs
        </button>
      </div>
      <ol className="pv-sum-setups">
        {groups.map((g, i) => (
          <li key={`${g.setupId ?? "bench"}-${i}`}>
            <span className="pv-wcs">{g.setup?.wcs ?? "—"}</span>
            <b>{g.setup?.name ?? "Bench · off the machine"}</b>
            <span className="faint">{g.items.map((it) => it.op.title).join(" → ")}</span>
          </li>
        ))}
      </ol>
    </section>
  );
}

function UpdatesSummary({ u }: { u: PartUpdates }) {
  if (u.commits.length === 0) return <div className="faint small">Already up to date.</div>;
  return (
    <div className="pv-updates">
      <div className="lbl">
        {u.commits.length} new commit{u.commits.length === 1 ? "" : "s"}
      </div>
      <ul>
        {u.commits.map((c) => (
          <li key={c.sha}>
            <span className="mono faint">{c.sha.slice(0, 7)}</span> {c.subject} <span className="faint">· {c.author}</span>
          </li>
        ))}
      </ul>
      {u.changedFiles.length > 0 && (
        <ul className="mono">
          {u.changedFiles.map((f) => (
            <li key={f.path}>
              <span className={`pv-chg ${f.change}`}>{f.change === "added" ? "+" : f.change === "deleted" ? "−" : "~"}</span> {f.path}
            </li>
          ))}
        </ul>
      )}
      {u.affectsOps.length > 0 && (
        <div className="pv-callout warn">
          <b>Changes files that runs are using:</b>
          <ul className="mono">
            {u.affectsOps.map((a) => (
              <li key={`${a.runId}:${a.opId}:${a.path}`}>
                {a.opId} · {a.path}
              </li>
            ))}
          </ul>
          A pull never changes the step in progress; the remaining pieces can switch to the new version afterwards.
        </div>
      )}
    </div>
  );
}

function GitSection({ part }: { part: PartDetail }) {
  const updates = useProjectStore((s) => s.partUpdates);
  const mine = updates && updates.partId === part.id ? updates : undefined;
  const isGit = part.origin.kind === "git";
  return (
    <section className="pv-card">
      <SectionTitle aside={<span className="mono faint small">{part.head ? part.head.slice(0, 8) : "no commits"}</span>}>Sync</SectionTitle>
      <div className="pv-git">
        <span className="pv-pill mono" title={isGit ? "Where this Part came from" : "A git repo on this controller"}>
          {part.origin.kind === "git" ? `${part.origin.url} @ ${part.origin.branch}` : "on this controller"}
        </span>
        {isGit && (
          <>
            <span className={`pv-pill${part.ahead > 0 ? " warn" : ""}`} title="Commits the controller made that aren't pushed yet">
              ↑ {part.ahead} to push
            </span>
            <span className={`pv-pill${part.behind > 0 ? " warn" : ""}`} title="Commits upstream that aren't pulled yet">
              ↓ {part.behind} to pull
            </span>
          </>
        )}
      </div>
      {isGit ? (
        <div className="pv-acts left">
          <button className="small" title="Check the remote for new commits (shows what changed first)" onClick={() => send({ type: "partFetch", partId: part.id })}>
            Check for changes
          </button>
          <button className="small" disabled={part.behind === 0 && !(mine && mine.commits.length > 0)} title="Pull the remote's changes into this Part" onClick={() => send({ type: "partPull", partId: part.id })}>
            Pull
          </button>
          <button className="small" disabled={part.ahead === 0} title="Push the controller's commits to the remote (the controller branch)" onClick={() => send({ type: "partPush", partId: part.id })}>
            Push
          </button>
        </div>
      ) : (
        <p className="pv-note">Edits made here are committed to this Part's repo. Import from git to sync with a design session elsewhere.</p>
      )}
      {mine && <UpdatesSummary u={mine} />}
    </section>
  );
}

function FactsSection({ part }: { part: PartDetail }) {
  const [text, setText] = useState("");
  const [tags, setTags] = useState("");
  const add = () => {
    const t = text.trim();
    if (!t) return;
    send({
      type: "partFact",
      partId: part.id,
      text: t,
      tags: tags
        .split(/[,\s]+/)
        .map((x) => x.trim())
        .filter((x) => x !== ""),
    });
    setText("");
    setTags("");
  };
  return (
    <section className="pv-card">
      <SectionTitle aside={<span className="faint small">{part.facts.length}</span>}>Learned facts</SectionTitle>
      {part.facts.length === 0 && <p className="pv-note">What the controller learns between runs: a tool that cuts under, a fixture that tilts. Saved to facts.md.</p>}
      <ul className="pv-facts">
        {[...part.facts].reverse().map((f) => (
          <li key={f.id}>
            <div>{f.text}</div>
            <div className="faint pv-fact-meta">
              {f.tags.map((t) => (
                <span key={t} className="pv-tag mono">
                  {t}
                </span>
              ))}
              <span>
                {f.source} · {fmtTime(f.ts)}
              </span>
            </div>
          </li>
        ))}
      </ul>
      <div className="pv-addfact">
        <input className="pv-in" aria-label="New fact" placeholder="Add a fact, e.g. T2 finishes 0.13 under" value={text} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => e.key === "Enter" && add()} />
        <input className="pv-in mono pv-in-tags" aria-label="Tags" title="Optional tags, e.g. tool:T2" placeholder="tags" value={tags} onChange={(e) => setTags(e.target.value)} onKeyDown={(e) => e.key === "Enter" && add()} />
        <button className="small" disabled={text.trim() === ""} onClick={add}>
          Add
        </button>
      </div>
    </section>
  );
}

const ModelViewer = lazy(() => import("../run/ModelViewer.tsx"));

class ViewerBoundary extends Component<{ children: ReactNode }, { error: string | undefined }> {
  override state = { error: undefined as string | undefined };
  static getDerivedStateFromError(e: unknown) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
  override render() {
    return this.state.error ? <div className="faint bad small">Viewer failed: {this.state.error}</div> : this.props.children;
  }
}

/** Viewers start open for the first few files; the rest open on click (each is a WebGL context). */
const OPEN_VIEWERS = 3;

function ModelsSection({ part }: { part: PartDetail }) {
  const models = part.files.filter((f) => MODEL_EXT.test(f.path));
  const pick = useUi((s) => s.bedModelPick);
  const run = useActiveRun();
  const processes = useProjectStore((s) => s.processes);
  const setup = run && run.partId === part.id ? setupForRun(run, processes[run.processId]) : undefined;
  const onBed = chooseModel(part.id, part.manifest, setup, pick)?.placement.file;
  const auto = !pick || pick.partId !== part.id;
  const [opened, setOpened] = useState<Set<string>>(() => new Set(models.slice(0, OPEN_VIEWERS).map((f) => f.path)));
  if (models.length === 0) return null;
  return (
    <section className="pv-card">
      <SectionTitle
        aside={
          !auto && (
            <button className="link small" onClick={() => useUi.setState({ bedModelPick: undefined })} title="Show the setup's (or the Part's default) model on the bed again">
              bed: automatic
            </button>
          )
        }
      >
        3D models · {models.length}
      </SectionTitle>
      <div className="rn-models">
        {models.map((f) => {
          const shown = onBed === f.path;
          return (
            <div key={f.path} className="rn-model-card">
              <div className="rn-model-head">
                <span className="mono">{f.path}</span>
                <span className="rn-sp" />
                <label className="check" title={shown ? "Shown on the bed" : "Show this model on the bed"}>
                  <input type="checkbox" checked={shown} onChange={() => useUi.setState({ bedModelPick: { partId: part.id, file: shown ? undefined : f.path } })} />
                  show on bed
                </label>
              </div>
              {opened.has(f.path) ? (
                <ViewerBoundary>
                  <Suspense fallback={<div className="rn-model-view rn-faint">Loading viewer…</div>}>
                    <ModelViewer partId={part.id} file={f.path} version={part.head} />
                  </Suspense>
                </ViewerBoundary>
              ) : (
                <button className="small" onClick={() => setOpened(new Set([...opened, f.path]))}>
                  View {sizeStr(f.size)}
                </button>
              )}
            </div>
          );
        })}
      </div>
      <p className="pv-note">
        Where a model sits comes from <span className="mono">model:</span> in part.yaml or a setup{auto ? "" : "; the bed is showing your pick"}.
      </p>
    </section>
  );
}

function FilesSection({ part }: { part: PartDetail }) {
  const gcode = part.files.filter((f) => f.kind === "gcode");
  const others = part.files.filter((f) => f.kind !== "gcode");
  return (
    <section className="pv-card">
      <SectionTitle aside={<span className="faint small">{part.files.length}</span>}>Files</SectionTitle>
      {part.files.length === 0 && <p className="pv-note">No files yet.</p>}
      {gcode.length > 0 && (
        <table className="pv-files">
          <tbody>
            {gcode.map((f) => (
              <tr key={f.path}>
                <td className="mono">{f.path}</td>
                <td className="mono faint" title={f.md5 ? `md5 ${f.md5}: travelers record exactly which file ran` : undefined}>
                  {f.md5 ? f.md5.slice(0, 8) : ""}
                </td>
                <td className="mono faint r">{sizeStr(f.size)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {others.length > 0 && (
        <table className="pv-files other">
          <tbody>
            {others.map((f) => (
              <tr key={f.path}>
                <td className="mono">{f.path}</td>
                <td className="faint">{f.kind}</td>
                <td className="mono faint r">{sizeStr(f.size)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

export function Overview({ part, process, go }: { part: PartDetail; process: Process | undefined; go: (s: PartSection) => void }) {
  return (
    <div className="pv-ov">
      <div className="pv-ov-main">
        <StepsSummary part={part} process={process} go={go} />
        <section className="pv-card pv-brief">
          <SectionTitle aside={<span className="mono faint small">{part.manifest.brief ?? "PART.md"}</span>}>Brief</SectionTitle>
          {part.briefMarkdown ? (
            <Markdown text={part.briefMarkdown} />
          ) : (
            <p className="pv-note">
              No brief yet. <span className="mono">{part.manifest.brief ?? "PART.md"}</span> says what the part is for, its critical sizes and what must not go wrong; the copilot reads it.
            </p>
          )}
        </section>
        {part.decisionsMarkdown && (
          <section className="pv-card pv-brief">
            <SectionTitle aside={<span className="mono faint small">{part.manifest.decisions ?? "decisions.md"}</span>}>Decisions</SectionTitle>
            <Markdown text={part.decisionsMarkdown} />
          </section>
        )}
        <ModelsSection part={part} />
      </div>
      <div className="pv-ov-side">
        <FactsSection part={part} />
        <FilesSection part={part} />
        <GitSection part={part} />
      </div>
    </div>
  );
}
