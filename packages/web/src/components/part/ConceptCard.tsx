import { useEffect, useRef, useState } from "react";
import type { Process, Run } from "@spindlemate/protocol";
import { useProjectStore } from "../../projectStore.ts";
import { requestDraft, useDraftRequest } from "./draftRequest.ts";
import { ImportForm } from "./EmptyStates.tsx";
import { fmtNum, groupSteps } from "./stepModel.ts";
import { partProcess, partRuns } from "./usePart.ts";
import "./part.css";

function cut(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

interface Names {
  part: string;
  setups: { name: string; wcs: string; steps: string[] }[];
  run: string;
  pieces: number;
  traveler: string[];
  real: boolean;
}

const EXAMPLE: Names = {
  part: "Motor mount plate",
  setups: [
    { name: "Setup 1 · Vise", wcs: "G54", steps: ["Clamp the blank", "Probe corner", "Profile and drill"] },
    { name: "Setup 2 · Flipped", wcs: "G55", steps: ["Flip onto parallels", "Face", "Measure thickness"] },
  ],
  run: "Run × 8",
  pieces: 8,
  traveler: ["✓ Profile 24:10", "✓ thickness 6.01", "G55.Z -0.005"],
  real: false,
};

/** The open Part's own names, so the card teaches with the person's work (design §3.5). */
function namesFrom(partName: string | undefined, process: Process | undefined, runs: Run[]): Names {
  if (!partName) return EXAMPLE;
  const groups = process ? groupSteps(process).filter((g) => g.setup && g.items.length > 0) : [];
  const setups = groups.slice(0, 2).map((g) => ({ name: g.setup?.name ?? "Setup", wcs: g.setup?.wcs ?? "G54", steps: g.items.slice(0, 3).map((it) => it.op.title) }));
  const run = runs[0];
  const done = run?.pieces.find((p) => p.ops.some((o) => o.status === "passed"));
  const traveler = done
    ? done.ops
        .filter((o) => o.status === "passed")
        .slice(0, 3)
        .map((o) => {
          const op = process?.ops.find((x) => x.id === o.opId);
          const m = o.measurements[0];
          return m ? `✓ ${m.feature} ${fmtNum(m.value, 2)}` : `✓ ${op?.title ?? o.opId}`;
        })
    : EXAMPLE.traveler;
  return {
    part: partName,
    setups: setups.length > 0 ? setups : [{ name: "Setup 1", wcs: "G54", steps: ["your first step"] }],
    run: run ? run.name : `Run × ${EXAMPLE.pieces}`,
    pieces: run?.quantity ?? EXAMPLE.pieces,
    traveler,
    real: true,
  };
}

function Diagram({ n }: { n: Names }) {
  const setupY = n.setups.length === 1 ? [34] : [8, 62];
  const pieces = Math.min(n.pieces, 6);
  return (
    <svg className="pv-diagram" viewBox="0 0 640 236" role="img" aria-label={`${n.part}: setups hold steps; a run makes pieces, each with a traveler`}>
      <defs>
        <marker id="pv-arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto">
          <path d="M0 0L8 4L0 8z" className="d-arrowhead" />
        </marker>
      </defs>
      {/* Part → Setups → Steps */}
      <text x="0" y="12" className="d-lane">
        WHAT YOU MAKE
      </text>
      <g transform="translate(0 20)">
        <rect x="0" y="30" width="128" height="44" rx="9" className="d-part" />
        <text x="64" y="50" className="d-k" textAnchor="middle">
          Part
        </text>
        <text x="64" y="65" className="d-v" textAnchor="middle">
          {cut(n.part, 18)}
        </text>
        {n.setups.map((s, i) => {
          const y = setupY[i] ?? 8;
          return (
            <g key={i}>
              <path d={`M128 52 C150 52 146 ${y + 18} 168 ${y + 18}`} className="d-link" markerEnd="url(#pv-arrow)" />
              <rect x="170" y={y} width="150" height="36" rx="8" className="d-setup" />
              <text x="180" y={y + 15} className="d-k">
                {cut(s.name, 20)}
              </text>
              <text x="180" y={y + 29} className="d-v mono">
                {s.wcs}
              </text>
              <path d={`M320 ${y + 18} H340`} className="d-link" markerEnd="url(#pv-arrow)" />
              {s.steps.map((t, j) => (
                <g key={j}>
                  <rect x={344 + j * 98} y={y + 4} width="92" height="28" rx="6" className="d-step" />
                  <text x={344 + j * 98 + 8} y={y + 22} className="d-s">
                    {cut(t, 13)}
                  </text>
                </g>
              ))}
            </g>
          );
        })}
      </g>
      {/* Run → Pieces → Traveler */}
      <text x="0" y="140" className="d-lane">
        MAKING IT
      </text>
      <g transform="translate(0 150)">
        <rect x="0" y="12" width="128" height="44" rx="9" className="d-run" />
        <text x="64" y="32" className="d-k" textAnchor="middle">
          Run
        </text>
        <text x="64" y="47" className="d-v" textAnchor="middle">
          {cut(n.run, 18)}
        </text>
        <path d="M128 34 H164" className="d-link" markerEnd="url(#pv-arrow)" />
        {Array.from({ length: pieces }, (_, i) => (
          <g key={i}>
            <circle cx={182 + i * 30} cy="34" r="12" className={`d-piece${i < 2 ? " done" : i === 2 ? " cur" : ""}`} />
            <text x={182 + i * 30} y="38" className="d-pn" textAnchor="middle">
              {i + 1}
            </text>
          </g>
        ))}
        {n.pieces > pieces && (
          <text x={182 + pieces * 30 - 6} y="38" className="d-v">
            …{n.pieces}
          </text>
        )}
        <path d={`M${182 + 2 * 30} 48 C${182 + 2 * 30} 70 420 72 444 60`} className="d-link" markerEnd="url(#pv-arrow)" />
        <rect x="446" y="0" width="190" height="80" rx="8" className="d-trav" />
        <text x="458" y="18" className="d-k">
          Traveler · piece 3
        </text>
        {n.traveler.map((t, i) => (
          <text key={i} x="458" y={36 + i * 15} className="d-s mono">
            {cut(t, 24)}
          </text>
        ))}
      </g>
    </svg>
  );
}

/** "How Parts work": one card, the person's own names when a Part is open. Escape closes. */
export function ConceptCard({ onClose }: { onClose: () => void }) {
  const part = useProjectStore((s) => s.part);
  const processes = useProjectStore((s) => s.processes);
  const runsMap = useProjectStore((s) => s.runs);
  const pending = useDraftRequest((s) => s.pending);
  const [importing, setImporting] = useState(false);
  const card = useRef<HTMLDivElement>(null);
  const process = partProcess(processes, part);
  const n = namesFrom(part?.name, process, partRuns(runsMap, part?.id, process?.id));
  const firstSetup = n.setups[0];

  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const prev = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
    card.current?.focus();
    // Escape closes the card. Like the palette, it's consumed here (preventDefault, capture phase),
    // so it doesn't also feed-hold the machine or close the drawer under the card; STOP in the top
    // bar stays reachable the whole time.
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) {
        e.preventDefault();
        close.current();
      }
    };
    document.addEventListener("keydown", key, true);
    return () => {
      document.removeEventListener("keydown", key, true);
      prev?.focus();
    };
  }, []);

  return (
    <div
      className="pv-concept-bg"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="pv-concept" role="dialog" aria-modal="true" aria-labelledby="pv-concept-h" tabIndex={-1} ref={card}>
        <div className="pv-concept-head">
          <h2 id="pv-concept-h">How Parts work</h2>
          <span className="faint small">{n.real ? `with ${n.part}` : "an example: a two-setup bracket"}</span>
          <span className="sp" />
          <button className="ghost small" aria-label="Close" onClick={onClose}>
            ✕
          </button>
        </div>
        <Diagram n={n} />
        <dl className="pv-defs">
          <div>
            <dt>Part</dt>
            <dd>
              The thing you make again{n.real ? ` (${n.part})` : ""}: its files, its notes and its steps, kept together in one folder that's a git repo.
            </dd>
          </div>
          <div>
            <dt>Setup</dt>
            <dd>
              One way the stock is held{firstSetup ? ` ("${firstSetup.name}")` : ""}, with its own work origin ({firstSetup?.wcs ?? "G54"}, G55…), so one setup can't overwrite another's.
            </dd>
          </div>
          <div>
            <dt>Step</dt>
            <dd>One thing in a setup: run a file, probe, measure, change an offset, or a checklist you do by hand. Numbers carry from one step to the next.</dd>
          </div>
          <div>
            <dt>Run</dt>
            <dd>Making several: the controller takes each piece through the steps, says what you do next, and does the arithmetic between steps.</dd>
          </div>
          <div>
            <dt>Piece and traveler</dt>
            <dd>Each piece gets a traveler: what ran, what was measured and which offsets changed, so piece 4 can be compared with piece 1.</dd>
          </div>
        </dl>
        <p className="pv-note">
          Nothing changes for plain jobs: you can still open a file and run it. A Part is there when you want the controller to remember how a part is made.
        </p>
        {importing && <ImportForm onDone={(sent) => (sent ? onClose() : setImporting(false))} />}
        <div className="pv-acts">
          <button
            className="primary"
            disabled={pending !== undefined}
            onClick={() => {
              requestDraft({ type: "draftFromSession", from: undefined, to: undefined });
              onClose();
            }}
          >
            Make one from today's session
          </button>
          <button aria-expanded={importing} onClick={() => setImporting(!importing)}>
            Open a folder or repo
          </button>
          <span className="sp" />
          <button className="ghost" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </div>
  );
}
