import { useEffect, useId, useState } from "react";
import { useProjectStore } from "../../projectStore.ts";
import { openConcept } from "../../ui.ts";
import { isDirty, syncEditor, useEditor } from "./editorStore.ts";
import { NoPart } from "./EmptyStates.tsx";
import { Overview, type PartSection } from "./Overview.tsx";
import { RunNow, Runs } from "./Runs.tsx";
import { Setups } from "./Setups.tsx";
import { Steps } from "./Steps.tsx";
import { partRuns, usePartProcess } from "./usePart.ts";
import "./part.css";

export type { PartSection };

const SECTIONS: { id: PartSection; label: string }[] = [
  { id: "overview", label: "Overview" },
  { id: "steps", label: "Steps" },
  { id: "setups", label: "Setups" },
  { id: "runs", label: "Runs" },
];

/**
 * The one Part view (Overview, Steps, Setups, Runs), shown in the job strip's drawer and the
 * Part tab. With no Part open it explains what a Part is and offers the ways in.
 * `section` picks the section to show (and is followed when it changes); the person can switch
 * inside the view.
 */
export function PartView({ section, onClose }: { section?: PartSection | undefined; onClose?: (() => void) | undefined }) {
  const part = useProjectStore((s) => s.part);
  const openPartId = useProjectStore((s) => s.openPartId);
  const parts = useProjectStore((s) => s.parts);
  const runs = useProjectStore((s) => s.runs);
  const saved = usePartProcess(part);
  const working = useEditor((s) => (part && s.partId === part.id ? s.working : undefined));
  const dirty = useEditor((s) => isDirty(s));
  const [cur, setCur] = useState<PartSection>(section ?? "overview");
  // the drawer and the side tab can both show the view: keep element ids unique
  const uid = useId();
  useEffect(() => {
    if (section) setCur(section);
  }, [section]);
  useEffect(() => {
    syncEditor(part?.id, saved);
  }, [part?.id, saved]);

  if (!part) {
    const name = parts.find((p) => p.id === openPartId)?.name;
    return (
      <div className="pv">
        {openPartId ? <div className="pv-loading">Opening {name ?? "the Part"}…</div> : <NoPart />}
      </div>
    );
  }

  const process = working ?? saved;
  const live = partRuns(runs, part.id, saved?.id).filter((r) => r.status === "active" || r.status === "paused").length;
  const count: Record<PartSection, string | undefined> = {
    overview: undefined,
    steps: process ? String(process.ops.length) : undefined,
    setups: process ? String(process.setups.length) : undefined,
    runs: live > 0 ? "●" : undefined,
  };
  return (
    <div className="pv">
      <header className="pv-head">
        <div className="pv-title">
          <h2>{part.name}</h2>
          <span className="faint">
            {[part.manifest.material, part.origin.kind === "git" ? `git · ${part.origin.branch}` : "on this controller"].filter(Boolean).join(" · ")}
          </span>
        </div>
        <span className="sp" />
        <button className="link small" onClick={() => openConcept()}>
          How Parts work
        </button>
        {onClose && (
          <button className="small pv-hide" title="Hide the steps and details (Esc). The Part stays open." onClick={onClose}>
            Hide
          </button>
        )}
        <nav className="pv-tabs" role="tablist" aria-label="Part sections">
          {SECTIONS.map((s) => (
            <button key={s.id} role="tab" id={`${uid}-tab-${s.id}`} aria-selected={cur === s.id} aria-controls={`${uid}-panel`} className={`pv-tab${cur === s.id ? " on" : ""}`} onClick={() => setCur(s.id)}>
              {s.label}
              {count[s.id] !== undefined && <span className={`pv-tab-n${s.id === "runs" ? " live" : ""}`}>{count[s.id]}</span>}
              {dirty && (s.id === "steps" || s.id === "setups") && <span className="pv-tab-dirty" title="Unsaved changes" aria-label="unsaved changes" />}
            </button>
          ))}
        </nav>
      </header>
      <div className="pv-body" id={`${uid}-panel`} role="tabpanel" aria-labelledby={`${uid}-tab-${cur}`}>
        {cur !== "runs" && <RunNow part={part} process={saved} go={setCur} />}
        {cur === "overview" && <Overview part={part} process={saved ?? working} go={setCur} />}
        {cur === "steps" && <Steps part={part} saved={saved} />}
        {cur === "setups" && <Setups part={part} />}
        {cur === "runs" && <Runs part={part} process={saved} go={setCur} />}
      </div>
    </div>
  );
}
