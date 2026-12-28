import { useState } from "react";
import { createRoot } from "react-dom/client";
import type { ProcessDraft } from "@spindlemate/protocol";
import { handleProjectMessage, useProjectStore } from "../../../projectStore.ts";
import { useUi } from "../../../ui.ts";
import { loadDemoRun } from "../../run/__fixtures__/demoRun.ts";
import { CopilotBody } from "../../copilot/CopilotPanel.tsx";
import { ConceptCard } from "../ConceptCard.tsx";
import { useDraftRequest } from "../draftRequest.ts";
import { DraftReview } from "../DraftReview.tsx";
import { DraftSheet, DraftSheetWaiting } from "../DraftSheet.tsx";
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
 *   view=sheet-repo | sheet-session    the whole draft sheet (M3 / M4) in a sheet host, a copilot
 *                                      column beside it (&w= sets the sheet width)
 *   view=sheet-wait&src=repo|session   the sheet while the draft is on its way
 *   view=sheet-empty                   the sheet when the session has nothing to save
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

/** The shell's sheet host, reduced: the sheet over the left of the page, a copilot column on the right. */
function SheetHostFrame() {
  const sheet = useUi((s) => s.sheet);
  return (
    <div className="hp-ws">
      {sheet && (
        <div className="sheet-host" style={width ? { right: "auto", width } : { right: 420 }} role="dialog" aria-label="Draft steps" data-testid="fixture">
          {sheet.kind === "draft" ? <DraftSheet key={sheet.draftId} draftId={sheet.draftId} /> : <DraftSheetWaiting source={sheet.source} />}
        </div>
      )}
      {!width && (
        <div className="hp-cp pane-copilot">
          <div className="hp-cp-h">Copilot</div>
          <CopilotBody />
        </div>
      )}
    </div>
  );
}

const SHEETS: Record<string, ProcessDraft> = { "sheet-repo": draftRepo, "sheet-session": draftSession };

function Harness() {
  if (view.startsWith("sheet-")) return <SheetHostFrame />;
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
  return sheet ? <div className="hp-sheet-probe">draft sheet: {sheet.kind === "draft" ? sheet.draftId : `reading the ${sheet.source}`}</div> : null;
}

// tests drive the store the way the socket would
(window as unknown as { __pv: unknown }).__pv = { message: handleProjectMessage, drafts: { repo: draftRepo, session: draftSession }, draft: (id: string) => useProjectStore.getState().drafts[id] };

const draft = DRAFTS[view] ?? SHEETS[view];
if (draft) useProjectStore.setState({ drafts: { [draft.id]: draft } });
if (SHEETS[view] && draft) {
  useProjectStore.setState({ parts: [{ id: "bracket", slug: "bracket", name: "Bracket", origin: { kind: "git", url: "https://github.com/you/bracket.git", branch: "main" }, head: undefined, behind: 0, ahead: 0, updatedAt: 0 } as never] });
  useUi.setState({ sheet: { kind: "draft", draftId: draft.id } });
}
if (view === "sheet-wait") {
  const src = params.get("src") === "repo" ? "repo" : "session";
  useUi.setState({ sheet: { kind: "drafting", source: src } });
  useDraftRequest.setState({ pending: { kind: src === "repo" ? "draftFromPart" : "draftFromSession", before: new Set(), draftError: undefined, at: Date.now() }, last: undefined, error: undefined, reason: undefined });
}
if (view === "sheet-empty") {
  useUi.setState({ sheet: { kind: "drafting", source: "session" } });
  useDraftRequest.setState({ pending: undefined, last: { type: "draftFromSession", from: undefined, to: undefined }, error: "Nothing in the journal for that span: no files, probes or offsets to make steps from.", reason: "empty_session" });
}
if (view !== "empty" && !draft && !view.startsWith("sheet-") && !(view === "concept" && params.get("part") !== "1")) loadDemoRun(params.get("req") ?? undefined);
// &noproc=1: the demo Part as if imported without a process.yaml (no steps, no runs)
if (params.get("noproc") === "1") {
  const s = useProjectStore.getState();
  useProjectStore.setState({ processes: {}, runs: {}, humanRequests: [], part: s.part ? { ...s.part, processes: [] } : undefined });
}

const root = document.getElementById("root");
if (root) createRoot(root).render(<Harness />);
