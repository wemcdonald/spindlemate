import { OpStockChips } from "../tools/StockChips.tsx";
import { useEffect, useRef, useState } from "react";
import { shortStepLabel, stepInText, workOriginName, type Op, type OpKind, type PartDetail, type Process, type Setup } from "@spindlemate/protocol";
import { errorMessage } from "../../api.ts";
import { useProjectStore } from "../../projectStore.ts";
import { cleanStreak } from "./actor.ts";
import { ActorChip, ProblemList } from "./bits.tsx";
import { editOp, editProcess, isDirty, loadSaved, revertEdits, saveEdits, setOpen, useEditor } from "./editorStore.ts";
import { NoProcess } from "./EmptyStates.tsx";
import { StepForm } from "./StepForms.tsx";
import { addOp, deleteOp, duplicateOp, groupSteps, KIND_INFO, KIND_ORDER, localProblems, mergeProblems, moveOp, moveOpTo, newOp, nextOpId, opDetail, problemCount, type Problems } from "./stepModel.ts";
import { gcodeFiles } from "./usePart.ts";
import { RunSetupButton, RunStepButton } from "./RunHere.tsx";
import { Code } from "../shell/Code.tsx";

/** Menu of step kinds, in plain words. */
function KindPicker({ onPick, label, className }: { onPick: (k: OpKind) => void; label: string; className?: string }) {
  const [open, setOpenMenu] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const down = (e: MouseEvent) => {
      if (root.current && !root.current.contains(e.target as Node)) setOpenMenu(false);
    };
    // Escape closes the menu and is consumed (no feed hold, and the drawer stays open): capture
    // phase, so it runs before the shell's document-level Escape handlers
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) {
        e.preventDefault();
        setOpenMenu(false);
      }
    };
    document.addEventListener("mousedown", down);
    document.addEventListener("keydown", key, true);
    return () => {
      document.removeEventListener("mousedown", down);
      document.removeEventListener("keydown", key, true);
    };
  }, [open]);
  return (
    <div className={`pv-picker${className ? ` ${className}` : ""}`} ref={root}>
      <button type="button" className="small pv-add" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpenMenu(!open)}>
        {label}
      </button>
      {open && (
        <div className="pv-menu" role="menu" aria-label="Kind of step">
          {KIND_ORDER.map((k) => (
            <button
              key={k}
              type="button"
              role="menuitem"
              className="pv-menu-item"
              onClick={() => {
                setOpenMenu(false);
                onPick(k);
              }}
            >
              <b>{KIND_INFO[k].label}</b>
              <small>{KIND_INFO[k].hint}</small>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function YamlView({ part }: { part: PartDetail }) {
  const path = part.manifest.process ?? "process.yaml";
  const [text, setText] = useState<string | undefined>(undefined);
  const [err, setErr] = useState<string | undefined>(undefined);
  useEffect(() => {
    let live = true;
    setText(undefined);
    setErr(undefined);
    fetch(`/api/parts/${encodeURIComponent(part.id)}/file?path=${encodeURIComponent(path)}`, { credentials: "same-origin" })
      .then(async (r) => {
        if (!r.ok) throw new Error(r.status === 400 ? `There's no ${path} in this Part yet. Saving creates it.` : `Couldn't read ${path} (${r.status}).`);
        return r.text();
      })
      .then((t) => live && setText(t))
      .catch((e: unknown) => live && setErr(errorMessage(e)));
    return () => {
      live = false;
    };
  }, [part.id, part.head, path]);
  return (
    <section className="pv-yaml" aria-label={path}>
      <div className="pv-yaml-h">
        <span className="mono">{path}</span>
        <span className="faint small">read-only · as committed in the Part</span>
      </div>
      <p className="pv-note">
        This is the file the steps are saved to. People and agents can edit it too, with git or over MCP; the controller loads the new version when it's committed, and runs already going stay on the version they started with.
      </p>
      {err ? <p className="pv-note">{err}</p> : text === undefined ? <p className="pv-note">Loading…</p> : <pre className="pv-yaml-body">{text}</pre>}
    </section>
  );
}

function SaveBar({ part, working, base, problems }: { part: PartDetail; working: Process; base: Process | undefined; problems: Problems }) {
  const saving = useEditor((s) => s.saving);
  const savedAt = useEditor((s) => s.savedAt);
  const dirty = isDirty({ working, base });
  const n = problemCount(problems);
  return (
    <div className="pv-savebar" role="region" aria-label="Save steps">
      {saving ? (
        <span className="pv-status">Saving {part.manifest.process ?? "process.yaml"}…</span>
      ) : n > 0 ? (
        <span className="pv-status bad">
          {n} problem{n === 1 ? "" : "s"} to fix{problems.general.length === 0 ? ": see the marked steps" : ""}
        </span>
      ) : dirty ? (
        <span className="pv-status">{base ? "Unsaved changes" : "New steps, not saved yet"}</span>
      ) : (
        <span className="pv-status faint">
          Saved{base ? ` · v${base.version}` : ""}
          {savedAt ? ` · ${new Date(savedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` : ""}
        </span>
      )}
      <span className="sp" />
      <button className="ghost small" disabled={!dirty || saving !== undefined} onClick={() => revertEdits()}>
        {base ? "Revert" : "Discard"}
      </button>
      <button className="primary" disabled={!dirty || saving !== undefined} title={`Write ${part.manifest.process ?? "process.yaml"} and commit it to the Part`} onClick={() => saveEdits(gcodeFiles(part))}>
        Save steps
      </button>
    </div>
  );
}

function SetupHead({ setup, items, saved, runBlock }: { setup: Setup | undefined; items: { op: Op }[]; saved: Process | undefined; runBlock: string | undefined }) {
  const first = items[0] && shortStepLabel(items[0].op.label);
  const savedSetup = setup && saved?.setups.find((x) => x.id === setup.id);
  return (
    <div className="pv-setup-h">
      {setup ? (
        <>
          <b>{setup.name}</b>
          <span className="pv-wcs" title="The work origin this setup's zero is kept in">
            {workOriginName(setup.wcs)}
            <Code c={setup.wcs} />
          </span>
          {saved && savedSetup && <RunSetupButton setup={savedSetup} process={saved} disabled={runBlock} />}
        </>
      ) : (
        <>
          <b>Bench · off the machine</b>
          <span className="faint small">steps in no setup</span>
        </>
      )}
      <span className="sp" />
      <span className="faint small">{first === undefined ? "no steps yet" : items.length === 1 ? `step ${first}` : `steps ${first}–${shortStepLabel(items[items.length - 1]?.op.label ?? "")}`}</span>
    </div>
  );
}

function StepsEditor({ part, working, base, saved }: { part: PartDetail; working: Process; base: Process | undefined; saved: Process | undefined }) {
  const open = useEditor((s) => s.open);
  const serverProblems = useEditor((s) => s.problems);
  const runs = useProjectStore((s) => s.runs);
  const [yaml, setYaml] = useState(false);
  const [drag, setDrag] = useState<number | undefined>(undefined);
  const files = gcodeFiles(part);
  const live = localProblems(working, files);
  const problems = mergeProblems(serverProblems, { ...live, general: [] });
  const runBlock = isDirty({ working, base }) ? "Save your changes first: runs use the saved steps" : undefined;
  const groups = groupSteps(working);
  const runList = Object.values(runs);
  const stale = saved && base && saved !== base && saved.version !== base.version && isDirty({ working, base });

  const add = (kind: OpKind, setup: Setup | undefined) => {
    const id = nextOpId(working.ops);
    editProcess((p) => addOp(p, newOp(kind, id, setup, files)));
    setOpen(id);
  };

  return (
    <div className="pv-steps">
      <div className="pv-toolbar">
        <span className="pv-count">
          <b>{working.ops.length}</b> step{working.ops.length === 1 ? "" : "s"} · <b>{working.setups.length}</b> setup{working.setups.length === 1 ? "" : "s"}
        </span>
        <span className="sp" />
        <button className="ghost small" aria-expanded={yaml} onClick={() => setYaml(!yaml)}>
          {yaml ? "Hide" : "View"} {part.manifest.process ?? "process.yaml"}
        </button>
        <KindPicker label="+ Add a step" className="right" onPick={(k) => add(k, working.setups[working.setups.length - 1])} />
      </div>
      {yaml && <YamlView part={part} />}
      {stale && (
        <div className="pv-callout warn" role="status">
          {part.manifest.process ?? "process.yaml"} changed while you were editing (now v{saved.version}, perhaps from git or an agent).{" "}
          <button className="small" onClick={() => loadSaved(saved)}>
            Load v{saved.version}
          </button>{" "}
          drops your edits; saving keeps yours.
        </div>
      )}
      <ProblemList items={serverProblems.general} />
      {working.ops.length === 0 && (
        <div className="pv-callout">
          <b>No steps yet.</b> Add the first one: a checklist for loading the stock, a probe, then the files you run. Each step is in a setup (how the stock is held, with its own work zero).
        </div>
      )}
      {groups.map((g, gi) => (
        <section key={`${g.setupId ?? "bench"}-${gi}`} className={`pv-setup${g.setup ? "" : " bench"}`} aria-label={g.setup ? g.setup.name : "Bench steps"}>
          <SetupHead setup={g.setup} items={g.items} saved={saved} runBlock={runBlock} />
          {g.setupId !== undefined && gi === groups.findIndex((x) => x.setupId === g.setupId) && <ProblemList items={problems.setups[g.setupId]} />}
          <ol className="pv-rows">
            {g.items.map(({ op, index }) => {
              const isOpen = open === op.id;
              const probs = problems.ops[op.id];
              return (
                <li
                  key={op.id}
                  className={`pv-row${isOpen ? " open" : ""}${probs?.length ? " has-problem" : ""}${drag === index ? " dragging" : ""}`}
                  onDragOver={(e) => {
                    if (drag !== undefined) e.preventDefault();
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    if (drag === undefined || drag === index) return;
                    // take the target's place: below it when dragging down, above it when dragging up
                    editProcess((p) => moveOpTo(p, drag, index, op.setupId));
                    setDrag(undefined);
                  }}
                >
                  <div className="pv-row-main">
                    <span
                      className="pv-grip"
                      draggable
                      aria-hidden
                      title="Drag to reorder"
                      onDragStart={(e) => {
                        setDrag(index);
                        e.dataTransfer.effectAllowed = "move";
                      }}
                      onDragEnd={() => setDrag(undefined)}
                    >
                      ⋮⋮
                    </span>
                    <span className="pv-n mono">{shortStepLabel(op.label)}</span>
                    <button className="pv-row-title" aria-expanded={isOpen} onClick={() => setOpen(isOpen ? undefined : op.id)}>
                      <b>{op.title || <span className="faint">Untitled step</span>}</b>
                      <small>{opDetail(op)}</small>
                    </button>
                    <OpStockChips op={op} files={part.files} />
                    {probs?.length ? (
                      <span className="pv-probbadge" title={probs.join("\n")}>
                        {probs.length} to fix
                      </span>
                    ) : null}
                    <ActorChip op={op} streak={cleanStreak(op.id, working.id, runList)} />
                    {saved && (() => {
                      const savedOp = saved.ops.find((o) => o.id === op.id);
                      return savedOp ? <RunStepButton op={savedOp} process={saved} disabled={runBlock} /> : null;
                    })()}
                    <span className="pv-rowacts">
                      <button className="ghost small" aria-label={`Move ${stepInText(op.label)} up`} title="Move up" disabled={index === 0} onClick={() => editProcess((p) => moveOp(p, index, -1))}>
                        ↑
                      </button>
                      <button className="ghost small" aria-label={`Move ${stepInText(op.label)} down`} title="Move down" disabled={index === working.ops.length - 1} onClick={() => editProcess((p) => moveOp(p, index, 1))}>
                        ↓
                      </button>
                      <button
                        className="ghost small"
                        aria-label={`Duplicate ${stepInText(op.label)}`}
                        title="Duplicate"
                        onClick={() => {
                          const id = nextOpId(working.ops);
                          editProcess((p) => duplicateOp(p, index));
                          setOpen(id);
                        }}
                      >
                        ⧉
                      </button>
                      <button className="ghost small" aria-label={`Delete ${stepInText(op.label)}`} title="Delete" onClick={() => editProcess((p) => deleteOp(p, index))}>
                        ✕
                      </button>
                    </span>
                  </div>
                  {!isOpen && <ProblemList items={probs} />}
                  {isOpen && <StepForm op={op} index={index} process={working} part={part} problems={probs} onChange={(o) => editOp(index, o)} />}
                </li>
              );
            })}
          </ol>
          <div className="pv-setup-f">
            <KindPicker label={`+ Add a step${g.setup ? ` to ${g.setup.name}` : " at the bench"}`} onPick={(k) => add(k, g.setup)} />
          </div>
        </section>
      ))}
      <SaveBar part={part} working={working} base={base} problems={problems} />
    </div>
  );
}

/** Steps section: the step editor, or "no steps yet" with ways to start. */
export function Steps({ part, saved }: { part: PartDetail; saved: Process | undefined }) {
  const working = useEditor((s) => (s.partId === part.id ? s.working : undefined));
  const base = useEditor((s) => s.base);
  if (!working) return <NoProcess part={part} />;
  return <StepsEditor part={part} working={working} base={base} saved={saved} />;
}

export { SaveBar };
