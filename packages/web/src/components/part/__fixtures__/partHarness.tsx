import { useState } from "react";
import { createRoot } from "react-dom/client";
import type { ProcessDraft } from "@mc/protocol";
import { handleProjectMessage, useProjectStore } from "../../../projectStore.ts";
import { useUi } from "../../../ui.ts";
import { loadDemoRun } from "../../run/__fixtures__/demoRun.ts";
import { ConceptCard } from "../ConceptCard.tsx";
import { DraftReview } from "../DraftReview.tsx";
import { PartView, type PartSection } from "../PartView.tsx";
import { draftRepo } from "./draftRepo.ts";
import { draftSession, draftSessionMeasured } from "./draftSession.ts";
import "../../../styles/index.css";
import "./partHarness.css";

/**
 * Dev-only page (vite dev server; `vite build` only builds index.html, so this never ships).
 * Renders the Part view pieces with fixtures, no server: /dev-part.html?view=…&theme=dark|light
 *   view=draft-repo | draft-session    DraftReview with the M3 / M4 drafts (real drafter output)
 *   view=draft-measured                the M4 draft after "I measured the part" (blanks to fill)
 *   view=concept[&part=1]              the concept card (with the demo Part's names)
 *   view=overview|steps|setups|runs    PartView on the demo menorah run (&w=420 for a narrow host)
 *   view=empty                         PartView with no Part open
 * Edits go nowhere (there's no socket); the store updates locally.
 */
const params = new URLSearchParams(location.search);
document.documentElement.dataset["theme"] = params.get("theme") === "light" ? "light" : "dark";
const view = params.get("view") ?? "draft-repo";
const width = Number(params.get("w") ?? "") || undefined;

const DRAFTS: Record<string, ProcessDraft> = { "draft-repo": draftRepo, "draft-session": draftSession, "draft-measured": draftSessionMeasured };

function DraftFrame({ id }: { id: string }) {
  const draft = useProjectStore((s) => s.drafts[id]);
  if (!draft) return null;
  return (
    <div className="hp-sheet" data-testid="fixture">
      <DraftReview draft={draft} />
    </div>
  );
}

function ConceptFrame() {
  const [open, setOpen] = useState(true);
  return (
    <div className="hp-shell">
      <div className="hp-top">STOP stays above</div>
      {open ? <ConceptCard onClose={() => setOpen(false)} /> : <button onClick={() => setOpen(true)}>What's a Part?</button>}
    </div>
  );
}

function Harness() {
  const d = DRAFTS[view];
  if (d) return <DraftFrame id={d.id} />;
  if (view === "concept") return <ConceptFrame />;
  const section = (["overview", "steps", "setups", "runs"] as const).find((s) => s === view) as PartSection | undefined;
  return (
    <div className="hp-host" data-testid="fixture" style={width ? { width } : undefined}>
      <SheetProbe />
      <PartView {...(section ? { section } : {})} />
    </div>
  );
}

/** Shows which draft sheet the shell would open (the shell's sheet host isn't in this page). */
function SheetProbe() {
  const sheet = useUi((s) => s.sheet);
  return sheet ? <div className="hp-sheet-probe">draft sheet: {sheet.draftId}</div> : null;
}

// tests drive the store the way the socket would
(window as unknown as { __pv: unknown }).__pv = { message: handleProjectMessage, drafts: { repo: draftRepo, session: draftSession }, draft: (id: string) => useProjectStore.getState().drafts[id] };

const draft = DRAFTS[view];
if (draft) useProjectStore.setState({ drafts: { [draft.id]: draft } });
if (view !== "empty" && !draft && !(view === "concept" && params.get("part") !== "1")) loadDemoRun(params.get("req") ?? undefined);
// &noproc=1: the demo Part as if imported without a process.yaml (no steps, no runs)
if (params.get("noproc") === "1") {
  const s = useProjectStore.getState();
  useProjectStore.setState({ processes: {}, runs: {}, humanRequests: [], part: s.part ? { ...s.part, processes: [] } : undefined });
}

const root = document.getElementById("root");
if (root) createRoot(root).render(<Harness />);
