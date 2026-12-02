import { Component, lazy, Suspense, useState, type ReactNode } from "react";
import { MODEL_EXT, type PartDetail, type PartUpdates } from "@mc/protocol";
import { useActiveRun, useProjectStore } from "../../projectStore.ts";
import { useUi } from "../../ui.ts";
import { chooseModel, setupForRun } from "../../bed/partContext.ts";
import { send } from "../../ws.ts";
import { Markdown } from "../copilot/Markdown.tsx";
import { fmtTime } from "./runUtil.ts";
import "./run.css";

function sizeStr(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function Section({ title, children, aside }: { title: string; children: React.ReactNode; aside?: React.ReactNode }) {
  return (
    <section className="rn-sec">
      <div className="rn-h2">
        <span className="rn-lbl">{title}</span>
        <div className="rn-sp" />
        {aside}
      </div>
      {children}
    </section>
  );
}

function UpdatesSummary({ u }: { u: PartUpdates }) {
  if (u.commits.length === 0) return <div className="rn-faint">Already up to date.</div>;
  return (
    <div className="rn-updates">
      <div className="rn-lbl">{u.commits.length} new commit{u.commits.length === 1 ? "" : "s"}</div>
      <ul>
        {u.commits.map((c) => (
          <li key={c.sha}>
            <span className="mono rn-faint">{c.sha.slice(0, 7)}</span> {c.subject} <span className="rn-faint">· {c.author}</span>
          </li>
        ))}
      </ul>
      {u.changedFiles.length > 0 && (
        <>
          <div className="rn-lbl">files</div>
          <ul className="mono">
            {u.changedFiles.map((f) => (
              <li key={f.path}>
                <span className={`rn-chg ${f.change}`}>{f.change === "added" ? "+" : f.change === "deleted" ? "−" : "~"}</span> {f.path}
              </li>
            ))}
          </ul>
        </>
      )}
      {u.affectsOps.length > 0 && (
        <div className="rn-note">
          <b>Affects ops in active runs:</b>
          <ul className="mono">
            {u.affectsOps.map((a) => (
              <li key={`${a.runId}:${a.opId}:${a.path}`}>
                {a.opId} · {a.path}
              </li>
            ))}
          </ul>
          <div>A pull never changes the op in progress; remaining pieces can adopt the new process version afterwards.</div>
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
    <Section title="Git" aside={<span className="mono rn-faint">{part.head ? part.head.slice(0, 8) : "no commits"}</span>}>
      <div className="rn-git">
        <span className="rn-pill">{part.origin.kind === "git" ? `${part.origin.url} @ ${part.origin.branch}` : "local repo"}</span>
        <span className={`rn-pill${part.ahead > 0 ? " warn" : ""}`}>↑ {part.ahead} ahead</span>
        <span className={`rn-pill${part.behind > 0 ? " warn" : ""}`}>↓ {part.behind} behind</span>
      </div>
      <div className="rn-actions rn-left">
        <button disabled={!isGit} title="Fetch from the git remote" onClick={() => send({ type: "partFetch", partId: part.id })}>
          Fetch
        </button>
        <button disabled={!isGit || (part.behind === 0 && !(mine && mine.commits.length > 0))} title="Pull remote changes into this part" onClick={() => send({ type: "partPull", partId: part.id })}>
          Pull
        </button>
        <button disabled={!isGit || part.ahead === 0} title="Push local commits to the git remote" onClick={() => send({ type: "partPush", partId: part.id })}>
          Push
        </button>
      </div>
      {mine && <UpdatesSummary u={mine} />}
    </Section>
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
    <Section title={`Facts · ${part.facts.length}`}>
      {part.facts.length === 0 && <div className="rn-faint">No learned facts yet.</div>}
      <ul className="rn-facts">
        {[...part.facts].reverse().map((f) => (
          <li key={f.id}>
            <div>{f.text}</div>
            <div className="rn-faint rn-fact-meta">
              {f.tags.map((t) => (
                <span key={t} className="rn-tag mono">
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
      <div className="rn-addfact">
        <input className="rn-in" placeholder="Add a fact (e.g. T2 finishes 0.13 under)" value={text} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => e.key === "Enter" && add()} />
        <input className="rn-in mono rn-in-tags" title="Optional tags for this fact, e.g. tool:T2" placeholder="tags: tool:T2" value={tags} onChange={(e) => setTags(e.target.value)} onKeyDown={(e) => e.key === "Enter" && add()} />
        <button disabled={text.trim() === ""} title="Save this fact to the part's notes" onClick={add}>
          Add
        </button>
      </div>
    </Section>
  );
}

const ModelViewer = lazy(() => import("./ModelViewer.tsx"));

class ViewerBoundary extends Component<{ children: ReactNode }, { error: string | undefined }> {
  override state = { error: undefined as string | undefined };
  static getDerivedStateFromError(e: unknown) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
  override render() {
    return this.state.error ? <div className="rn-faint bad">Viewer failed: {this.state.error}</div> : this.props.children;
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
    <Section
      title={`3D models · ${models.length}`}
      aside={
        !auto && (
          <button className="link" onClick={() => useUi.setState({ bedModelPick: undefined })} title="Show the setup's (or the part's default) model on the bed again">
            bed: automatic
          </button>
        )
      }
    >
      <div className="rn-models">
        {models.map((f) => {
          const shown = onBed === f.path;
          return (
            <div key={f.path} className="rn-model-card">
              <div className="rn-model-head">
                <span className="mono">{f.path}</span>
                <span className="rn-sp" />
                <label className="check" title={shown ? "Shown on the bed" : "Show this model on the bed"}>
                  <input
                    type="checkbox"
                    checked={shown}
                    onChange={() => useUi.setState({ bedModelPick: { partId: part.id, file: shown ? undefined : f.path } })}
                  />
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
                <button onClick={() => setOpened(new Set([...opened, f.path]))}>View {sizeStr(f.size)}</button>
              )}
            </div>
          );
        })}
      </div>
      <div className="rn-faint small">
        Placement comes from <span className="mono">model:</span> in part.yaml or a setup in process.yaml{auto ? "" : "; the bed is showing your pick"}.
      </div>
    </Section>
  );
}

export function PartPanel() {
  const part = useProjectStore((s) => s.part);
  const openPartId = useProjectStore((s) => s.openPartId);
  if (!part) {
    return (
      <div className="rn-panel">
        <div className="rn-empty">{openPartId ? "Loading part…" : "No project open. Pick or create a part from the top bar."}</div>
      </div>
    );
  }
  const gcode = part.files.filter((f) => f.kind === "gcode");
  const others = part.files.filter((f) => f.kind !== "gcode");
  return (
    <div className="rn-panel rn-partpanel">
      <div className="rn-parthead">
        <h3>{part.name}</h3>
        <span className="rn-lbl">{part.manifest.material ?? ""}</span>
      </div>

      <ModelsSection part={part} />

      <Section title="Brief">
        {part.briefMarkdown ? <Markdown text={part.briefMarkdown} /> : <div className="rn-faint">No brief ({part.manifest.brief ?? "PART.md"}).</div>}
      </Section>

      <Section title="Decisions">
        {part.decisionsMarkdown ? <Markdown text={part.decisionsMarkdown} /> : <div className="rn-faint">No decisions logged.</div>}
      </Section>

      <FactsSection part={part} />

      <Section title={`Files · ${part.files.length}`}>
        {gcode.length > 0 && (
          <table className="rn-files">
            <tbody>
              {gcode.map((f) => (
                <tr key={f.path}>
                  <td className="mono">{f.path}</td>
                  <td className="mono rn-faint">{f.md5 ? `md5 ${f.md5.slice(0, 10)}` : ""}</td>
                  <td className="mono rn-faint r">{sizeStr(f.size)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {others.length > 0 && (
          <table className="rn-files rn-files-other">
            <tbody>
              {others.map((f) => (
                <tr key={f.path}>
                  <td className="mono">{f.path}</td>
                  <td className="rn-faint">{f.kind}</td>
                  <td className="mono rn-faint r">{sizeStr(f.size)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {part.files.length === 0 && <div className="rn-faint">No files.</div>}
      </Section>

      <GitSection part={part} />

      <Section title={`Processes · ${part.processes.length}`}>
        {part.processes.length === 0 && <div className="rn-faint">No process defined ({part.manifest.process ?? "process.yaml"}).</div>}
        <ul className="rn-plist">
          {part.processes.map((p) => (
            <li key={p.id}>
              <b>{p.name}</b> <span className="mono rn-faint">v{p.version} · {p.ops} ops</span>
            </li>
          ))}
        </ul>
      </Section>
    </div>
  );
}
