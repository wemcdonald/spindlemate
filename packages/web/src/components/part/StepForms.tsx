import { createContext, useContext, useRef, useState, type ReactNode } from "react";
import { stepInText, storedSlot, workOriginName, type CaptureSpec, type ExpectedFeature, type Gate, type Op, type OpKind, type OriginAxis, type PartDetail, type PlanInput, type Process, type Requirement, type StepInput, type StoredValue, type WcsSlot } from "@spindlemate/protocol";
import { NumIn, NumOrExprIn, ProblemList } from "./bits.tsx";
import { ROUTINES, routineInfo } from "./routines.ts";
import { blankFeature, changeKind, earlierValues, exprRefs, KIND_INFO, KIND_ORDER, ownValues, WCS_SLOTS, type ValueRef } from "./stepModel.ts";
import { gcodeFiles } from "./usePart.ts";

// ---------------------------------------------------------------------------
// Expressions: an input that reads its references back in plain words, and a list of the values
// a step can use (click one to put it in the focused expression)
// ---------------------------------------------------------------------------

interface InsertTarget {
  insert: (text: string) => void;
}
const InsertCtx = createContext<{ target: { current: InsertTarget | undefined } } | undefined>(undefined);

function ExprIn({ value, onChange, label, process, index, placeholder }: { value: string; onChange: (v: string) => void; label: string; process: Process; index: number; placeholder?: string }) {
  const ctx = useContext(InsertCtx);
  const el = useRef<HTMLInputElement>(null);
  const refs = exprRefs(value);
  const pos = new Map(process.ops.map((o, i) => [o.id, i] as const));
  return (
    <div className="pv-expr">
      <input
        ref={el}
        className="pv-in mono"
        aria-label={label}
        placeholder={placeholder}
        value={value}
        spellCheck={false}
        onFocus={() => {
          if (!ctx) return;
          ctx.target.current = {
            insert: (text) => {
              const input = el.current;
              const at = input?.selectionStart ?? value.length;
              const end = input?.selectionEnd ?? at;
              const next = value.slice(0, at) + text + value.slice(end);
              onChange(next);
              requestAnimationFrame(() => {
                input?.focus();
                input?.setSelectionRange(at + text.length, at + text.length);
              });
            },
          };
        }}
        onChange={(e) => onChange(e.target.value)}
      />
      {refs.length > 0 && (
        <div className="pv-expr-read">
          {refs.map((r, k) => {
            const j = pos.get(r.op);
            const op = j !== undefined ? process.ops[j] : undefined;
            if (j === undefined) return <span key={k} className="pv-ref bad">{`no step ${r.op}`}</span>;
            if (j >= index)
              return (
                <span key={k} className="pv-ref bad" title="A step can only use values from steps before it">
                  {j === index ? `${r.op} is this step: use just ${r.name}` : `${r.name}: ${r.op} is ${stepInText(op?.label || `Step ${j + 1}`)}, which comes later`}
                </span>
              );
            return (
              <span key={k} className="pv-ref" title={`${r.op}.${r.name}`}>
                <b>{r.name}</b> from {stepInText(op?.label || `Step ${j + 1}`)}
                {op ? `, ${op.title}` : ""}
              </span>
            );
          })}
        </div>
      )}
    </div>
  );
}

function ValueHelp({ own, earlier, intro }: { own: ValueRef[]; earlier: ValueRef[]; intro: string }) {
  const ctx = useContext(InsertCtx);
  const chip = (v: ValueRef) => (
    <button
      key={v.ref}
      type="button"
      className="pv-valchip"
      title={`${v.what}. Click to put it in the expression you were editing.`}
      onMouseDown={(e) => e.preventDefault()}
      onClick={() => ctx?.target.current?.insert(v.ref)}
    >
      <span className="mono">{v.ref}</span>
      <small>{v.what}</small>
    </button>
  );
  return (
    <div className="pv-valhelp">
      <p className="pv-note">{intro}</p>
      {own.length > 0 && (
        <div className="pv-vals">
          <span className="lbl">This step</span>
          {own.map(chip)}
        </div>
      )}
      <div className="pv-vals">
        <span className="lbl">Earlier steps</span>
        {earlier.length > 0 ? earlier.map(chip) : <span className="faint small">No earlier step produces a value yet (probe, measure or check steps do).</span>}
      </div>
      <p className="pv-note mono">+ − * / ^ ( ) · sqrt abs min max avg round · comparisons &lt; &lt;= == for checks</p>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Small list editors
// ---------------------------------------------------------------------------

function ListRowActions({ index, length, onMove, onRemove, what }: { index: number; length: number; onMove: (to: number) => void; onRemove: () => void; what: string }) {
  return (
    <span className="pv-rowacts">
      <button type="button" className="ghost small" disabled={index === 0} aria-label={`Move ${what} up`} onClick={() => onMove(index - 1)}>
        ↑
      </button>
      <button type="button" className="ghost small" disabled={index === length - 1} aria-label={`Move ${what} down`} onClick={() => onMove(index + 1)}>
        ↓
      </button>
      <button type="button" className="ghost small" aria-label={`Remove ${what}`} onClick={onRemove}>
        ✕
      </button>
    </span>
  );
}

function moveItem<T>(list: readonly T[], from: number, to: number): T[] {
  const out = [...list];
  const [x] = out.splice(from, 1);
  if (x !== undefined) out.splice(to, 0, x);
  return out;
}

/**
 * "In this step Will sets the setup's work origin on these axes." The Now bar then offers buttons
 * for that origin and shows which axes are set; a cut warns when they weren't set on the piece.
 */
function SetsOrigin({ op, process, onChange }: { op: Op; process: Process; onChange: (op: Op) => void }) {
  const setup = process.setups.find((s) => s.id === op.setupId);
  const axes = op.setsOrigin ?? [];
  const toggle = (a: OriginAxis, on: boolean) => {
    const next = (["x", "y", "z"] as const).filter((x) => (x === a ? on : axes.includes(x)));
    onChange({ ...op, setsOrigin: next.length ? next : undefined });
  };
  return (
    <div className="pv-list" role="group" aria-label="Sets the work origin">
      <span className="lbl">Sets the work origin</span>
      {setup ? (
        <>
          <span className="pv-inline">
            {(["x", "y", "z"] as const).map((a) => (
              <label key={a} className="check">
                <input type="checkbox" checked={axes.includes(a)} onChange={(e) => toggle(a, e.target.checked)} />
                {a.toUpperCase()}
              </label>
            ))}
          </span>
          <p className="pv-note">
            Tick the axes this step zeroes in {workOriginName(setup.wcs)} ({setup.wcs}), {setup.name}'s origin. The Now bar then shows buttons that set that origin (not whichever is active) and which axes are done, and a cut warns if they weren't set on this piece.
          </p>
        </>
      ) : (
        <p className="pv-note">Give the step a setup first: the origin it sets is the setup's.</p>
      )}
    </div>
  );
}

function Checklist({ items, onChange }: { items: string[]; onChange: (v: string[]) => void }) {
  return (
    <div className="pv-list">
      <span className="lbl">Checklist</span>
      {items.map((it, i) => (
        <div key={i} className="pv-list-row">
          <span className="pv-tick" aria-hidden />
          <input
            className="pv-in"
            aria-label={`Checklist item ${i + 1}`}
            placeholder={i === 0 ? "e.g. Clamp the blank in the vise, 5 mm above the jaws" : "Next thing to do"}
            value={it}
            autoFocus={it === "" && i === items.length - 1 && items.length > 1}
            onChange={(e) => onChange(items.map((x, j) => (j === i ? e.target.value : x)))}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                onChange([...items.slice(0, i + 1), "", ...items.slice(i + 1)]);
              }
            }}
          />
          <ListRowActions index={i} length={items.length} what={`item ${i + 1}`} onMove={(to) => onChange(moveItem(items, i, to))} onRemove={() => onChange(items.filter((_, j) => j !== i))} />
        </div>
      ))}
      <button type="button" className="small pv-add" onClick={() => onChange([...items, ""])}>
        + Add an item
      </button>
    </div>
  );
}

function FeatureList({ features, onChange, title, empty }: { features: ExpectedFeature[]; onChange: (v: ExpectedFeature[]) => void; title: string; empty: string }) {
  const set = (i: number, f: ExpectedFeature) => onChange(features.map((x, j) => (j === i ? f : x)));
  return (
    <div className="pv-list">
      <span className="lbl">{title}</span>
      {features.length === 0 && <p className="pv-note">{empty}</p>}
      {features.map((f, i) => {
        const sym = f.tolMinus === f.tolPlus;
        return (
          <div key={i} className="pv-feat">
            <label className="pv-field">
              <span className="lbl">Name</span>
              <input className="pv-in mono" aria-label="Measurement name" value={f.name} onChange={(e) => set(i, { ...f, name: e.target.value })} />
            </label>
            <label className="pv-field pv-grow">
              <span className="lbl">Where, with what</span>
              <input className="pv-in" aria-label="Where to measure" placeholder="e.g. thickness at the four corners, calipers" value={f.where === f.name ? "" : f.where} onChange={(e) => set(i, { ...f, where: e.target.value })} />
            </label>
            <label className="pv-field pv-num">
              <span className="lbl">Expect</span>
              <NumIn label="Nominal" value={f.nominal} onChange={(n) => set(i, { ...f, nominal: n ?? 0 })} />
            </label>
            {sym ? (
              <label className="pv-field pv-num">
                <span className="lbl">±</span>
                <NumIn label="Tolerance" value={f.tolPlus} onChange={(n) => set(i, { ...f, tolPlus: n ?? 0, tolMinus: n ?? 0 })} />
              </label>
            ) : (
              <>
                <label className="pv-field pv-num">
                  <span className="lbl">−</span>
                  <NumIn label="Minus tolerance" value={f.tolMinus} onChange={(n) => set(i, { ...f, tolMinus: n ?? 0 })} />
                </label>
                <label className="pv-field pv-num">
                  <span className="lbl">+</span>
                  <NumIn label="Plus tolerance" value={f.tolPlus} onChange={(n) => set(i, { ...f, tolPlus: n ?? 0 })} />
                </label>
              </>
            )}
            <label className="pv-field pv-unit">
              <span className="lbl">Unit</span>
              <select className="pv-in" value={f.unit} onChange={(e) => set(i, { ...f, unit: e.target.value === "deg" ? "deg" : "mm" })}>
                <option value="mm">mm</option>
                <option value="deg">°</option>
              </select>
            </label>
            <span className="pv-feat-acts">
              <button type="button" className="ghost small" title={sym ? "Different minus and plus tolerances" : "One ± tolerance"} onClick={() => set(i, sym ? { ...f, tolMinus: f.tolPlus } : { ...f, tolMinus: f.tolPlus })}>
                {sym ? "−/+" : "±"}
              </button>
              <ListRowActions index={i} length={features.length} what={`measurement ${i + 1}`} onMove={(to) => onChange(moveItem(features, i, to))} onRemove={() => onChange(features.filter((_, j) => j !== i))} />
            </span>
          </div>
        );
      })}
      <button type="button" className="small pv-add" onClick={() => onChange([...features, blankFeature(`size${features.length + 1}`)])}>
        + Add a measurement
      </button>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Probe routines and inline probe moves
// ---------------------------------------------------------------------------

type Spec = { routine: string | undefined; params: Record<string, number | string> | undefined; plan: PlanInput | undefined };

function RoutineSpec({ spec, onChange, title, verb }: { spec: Spec; onChange: (s: Spec) => void; title: string; verb: string }) {
  const mode = spec.plan ? "plan" : "routine";
  const info = routineInfo(spec.routine);
  const params = spec.params ?? {};
  return (
    <div className="pv-spec">
      <div className="pv-seg" role="radiogroup" aria-label={`How it ${verb}`}>
        <button type="button" role="radio" aria-checked={mode === "routine"} className={mode === "routine" ? "on" : ""} onClick={() => onChange({ routine: spec.routine ?? "probeZ", params: spec.params ?? { maxDepth: 20 }, plan: undefined })}>
          Built-in routine
        </button>
        <button
          type="button"
          role="radio"
          aria-checked={mode === "plan"}
          className={mode === "plan" ? "on" : ""}
          onClick={() => onChange({ routine: undefined, params: undefined, plan: spec.plan ?? { title, summary: "", steps: [{ description: "Probe down to the top", gcode: ["G38.2 Z-20 F150"], risk: "high", capture: { kind: "probe", name: "top_z", axis: "z" } }] } })}
        >
          My own moves
        </button>
      </div>
      {mode === "routine" ? (
        <>
          <label className="pv-field">
            <span className="lbl">Routine</span>
            <select className="pv-in" value={spec.routine ?? ""} onChange={(e) => onChange({ ...spec, routine: e.target.value })}>
              {!info && <option value={spec.routine ?? ""}>{spec.routine ?? "Pick one"}</option>}
              {ROUTINES.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.label}
                </option>
              ))}
            </select>
          </label>
          {info && <p className="pv-note">{info.what} Coordinates are machine coordinates; a setting can also be an expression over earlier values.</p>}
          <div className="pv-params">
            {(info?.params ?? Object.keys(params).map((k) => ({ key: k, label: k, hint: "", required: false }))).map((prm) => (
              <label key={prm.key} className="pv-field" title={prm.hint}>
                <span className="lbl">
                  {prm.label}
                  {prm.required ? " *" : ""}
                </span>
                <NumOrExprIn
                  label={prm.label}
                  placeholder={prm.required ? "required" : "default"}
                  value={params[prm.key]}
                  {...("text" in prm && prm.text ? { text: true } : {})}
                  onChange={(v) => {
                    const next = { ...params };
                    if (v === undefined) delete next[prm.key];
                    else next[prm.key] = v;
                    onChange({ ...spec, params: next });
                  }}
                />
              </label>
            ))}
          </div>
          {info && (
            <p className="pv-note">
              Records {info.captures.map((c, i) => (
                <span key={c.name}>
                  {i > 0 ? ", " : ""}
                  <span className="mono">{c.name}</span> ({c.what})
                </span>
              ))}
              .
            </p>
          )}
        </>
      ) : (
        spec.plan && <PlanSteps plan={spec.plan} onChange={(plan) => onChange({ ...spec, plan })} />
      )}
    </div>
  );
}

function captureOf(kind: string, name: string, prev: CaptureSpec | undefined): CaptureSpec | undefined {
  if (kind === "probe") return { kind: "probe", name, axis: prev?.kind === "probe" ? prev.axis : "z" };
  if (kind === "position") return { kind: "position", name, frame: prev?.kind === "position" ? prev.frame : "machine" };
  return undefined;
}

function PlanSteps({ plan, onChange }: { plan: PlanInput; onChange: (p: PlanInput) => void }) {
  const set = (i: number, s: StepInput) => onChange({ ...plan, steps: plan.steps.map((x, j) => (j === i ? s : x)) });
  return (
    <div className="pv-list">
      <span className="lbl">Probe moves (run in order, each checked by the safety classifier)</span>
      {plan.steps.map((s, i) => (
        <div key={i} className="pv-move">
          <div className="pv-move-h">
            <span className="pv-n mono">{i + 1}</span>
            <input className="pv-in pv-grow" aria-label={`Move ${i + 1} description`} placeholder="What this move does" value={s.description} onChange={(e) => set(i, { ...s, description: e.target.value })} />
            <ListRowActions index={i} length={plan.steps.length} what={`move ${i + 1}`} onMove={(to) => onChange({ ...plan, steps: moveItem(plan.steps, i, to) })} onRemove={() => onChange({ ...plan, steps: plan.steps.filter((_, j) => j !== i) })} />
          </div>
          <textarea
            className="pv-in mono"
            rows={Math.max(1, s.gcode.length)}
            aria-label={`Move ${i + 1} G-code`}
            spellCheck={false}
            placeholder="G38.2 Z-20 F150"
            value={s.gcode.join("\n")}
            onChange={(e) => set(i, { ...s, gcode: e.target.value.split("\n") })}
            onBlur={() => set(i, { ...s, gcode: s.gcode.map((l) => l.trim()).filter((l) => l !== "") })}
          />
          <div className="pv-move-f">
            <label className="pv-field">
              <span className="lbl">Keep</span>
              <select
                className="pv-in"
                value={s.capture?.kind ?? "none"}
                onChange={(e) => {
                  const cap = captureOf(e.target.value, s.capture?.name ?? `v${i + 1}`, s.capture);
                  const { capture: _c, ...rest } = s;
                  set(i, cap ? { ...rest, capture: cap } : rest);
                }}
              >
                <option value="none">nothing</option>
                <option value="probe">where the probe touched</option>
                <option value="position">the position after it</option>
              </select>
            </label>
            {s.capture && s.capture.kind !== "wcs" && (
              <>
                <label className="pv-field">
                  <span className="lbl">as</span>
                  <input className="pv-in mono" aria-label="Value name" value={s.capture.name} onChange={(e) => s.capture && set(i, { ...s, capture: { ...s.capture, name: e.target.value } })} />
                </label>
                {s.capture.kind === "probe" && (
                  <label className="pv-field">
                    <span className="lbl">axis</span>
                    <select className="pv-in" value={s.capture.axis} onChange={(e) => s.capture?.kind === "probe" && set(i, { ...s, capture: { ...s.capture, axis: e.target.value === "x" ? "x" : e.target.value === "y" ? "y" : "z" } })}>
                      <option value="x">X</option>
                      <option value="y">Y</option>
                      <option value="z">Z</option>
                    </select>
                  </label>
                )}
              </>
            )}
            <label className="pv-field">
              <span className="lbl">Risk</span>
              <select
                className="pv-in"
                value={s.risk ?? "low"}
                onChange={(e) => {
                  const r = e.target.value === "high" ? "high" : e.target.value === "medium" ? "medium" : "low";
                  set(i, { ...s, risk: r });
                }}
              >
                <option value="low">low</option>
                <option value="medium">medium</option>
                <option value="high">high (touches or nears the work)</option>
              </select>
            </label>
          </div>
        </div>
      ))}
      <button type="button" className="small pv-add" onClick={() => onChange({ ...plan, steps: [...plan.steps, { description: "", gcode: [], risk: "low" }] })}>
        + Add a move
      </button>
    </div>
  );
}

/**
 * Named values worked out from expressions: each row is Name (what Will reads) · key (what later
 * steps use) = expression. `labels` holds the names by key.
 */
function NamedExprs({
  entries,
  onChange,
  labels,
  onLabels,
  process,
  index,
  nameLabel,
  addLabel,
}: {
  entries: Record<string, string>;
  onChange: (v: Record<string, string>) => void;
  labels: Record<string, string> | undefined;
  onLabels: (l: Record<string, string> | undefined) => void;
  process: Process;
  index: number;
  nameLabel: string;
  addLabel: string;
}) {
  const list = Object.entries(entries);
  const rebuild = (rows: [string, string][]) => onChange(Object.fromEntries(rows));
  const setLabel = (key: string, text: string) => {
    const next = { ...(labels ?? {}) };
    if (text.trim() === "") delete next[key];
    else next[key] = text;
    onLabels(Object.keys(next).length ? next : undefined);
  };
  const renameKey = (from: string, to: string) => {
    if (!labels || labels[from] === undefined) return;
    const next = { ...labels, [to]: labels[from]! };
    delete next[from];
    onLabels(next);
  };
  return (
    <div className="pv-list">
      {list.map(([k, v], i) => (
        <div key={i} className="pv-named pv-named-l">
          <input className="pv-in pv-label" aria-label={`Name of ${k}`} placeholder="What it is, e.g. Bar top Z" value={labels?.[k] ?? ""} onChange={(e) => setLabel(k, e.target.value)} />
          <input
            className="pv-in mono pv-name"
            aria-label={nameLabel}
            title="The key later steps use"
            value={k}
            onChange={(e) => {
              renameKey(k, e.target.value);
              rebuild(list.map((x, j) => (j === i ? [e.target.value, x[1]] : x)));
            }}
          />
          <span className="faint">=</span>
          <ExprIn label={`${k} expression`} value={v} process={process} index={index} placeholder="topZ - 16.265" onChange={(nv) => rebuild(list.map((x, j) => (j === i ? [x[0], nv] : x)))} />
          <button type="button" className="ghost small" aria-label={`Remove ${k}`} onClick={() => rebuild(list.filter((_, j) => j !== i))}>
            ✕
          </button>
        </div>
      ))}
      <button
        type="button"
        className="small pv-add"
        onClick={() => {
          let n = list.length + 1;
          while (entries[`value${n}`] !== undefined) n++;
          onChange({ ...entries, [`value${n}`]: "" });
        }}
      >
        {addLabel}
      </button>
    </div>
  );
}

const STORE_SLOTS = ["G54", "G55", "G56", "G57", "G58", "G59", "G59.1", "G59.2", "G59.3"] as const;
const STORE_AXES = ["X", "Y", "Z", "A"] as const;

/** Values a cut's file leaves in work origin slots (probe files): Name · key · slot and axis. */
function StoredList({ stores, onChange }: { stores: Record<string, StoredValue> | undefined; onChange: (v: Record<string, StoredValue> | undefined) => void }) {
  const list = Object.entries(stores ?? {});
  const rebuild = (rows: [string, StoredValue][]) => onChange(rows.length ? Object.fromEntries(rows) : undefined);
  return (
    <div className="pv-list">
      {list.map(([k, v], i) => {
        const { slot, axis } = storedSlot(v.from) ?? { slot: "G59", axis: "Z" };
        const set = (patch: Partial<StoredValue>) => rebuild(list.map((x, j) => (j === i ? [x[0], { ...x[1], ...patch }] : x)));
        return (
          <div key={i} className="pv-named pv-named-l">
            <input className="pv-in pv-label" aria-label={`Name of ${k}`} placeholder="What it is, e.g. Crown height at X55" value={v.label} onChange={(e) => set({ label: e.target.value })} />
            <input className="pv-in mono pv-name" aria-label="Stored value key" title="The key later steps use" value={k} onChange={(e) => rebuild(list.map((x, j) => (j === i ? [e.target.value, x[1]] : x)))} />
            <span className="faint">in</span>
            <select className="pv-in pv-tiny" aria-label={`Work origin ${k} is stored in`} value={slot} onChange={(e) => set({ from: `${e.target.value}.${axis}` })}>
              {STORE_SLOTS.map((w) => (
                <option key={w} value={w}>
                  {workOriginName(w)} ({w})
                </option>
              ))}
            </select>
            <select className="pv-in pv-tiny mono" aria-label={`Axis ${k} is stored in`} value={axis} onChange={(e) => set({ from: `${slot}.${e.target.value}` })}>
              {STORE_AXES.map((a) => (
                <option key={a}>{a}</option>
              ))}
            </select>
            <button type="button" className="ghost small" aria-label={`Remove ${k}`} onClick={() => rebuild(list.filter((_, j) => j !== i))}>
              ✕
            </button>
          </div>
        );
      })}
      <button
        type="button"
        className="small pv-add"
        onClick={() => {
          let n = list.length + 1;
          while (stores?.[`stored${n}`] !== undefined) n++;
          onChange({ ...(stores ?? {}), [`stored${n}`]: { label: "", from: "G59.Z" } });
        }}
      >
        + Add a stored value
      </button>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Requirements and pass-if checks
// ---------------------------------------------------------------------------

function Requirements({ op, process, index, onChange }: { op: Op; process: Process; index: number; onChange: (r: Requirement[]) => void }) {
  const reqs = op.requires;
  const find = <K extends Requirement["kind"]>(k: K) => reqs.find((r): r is Extract<Requirement, { kind: K }> => r.kind === k);
  const toggle = (k: Requirement["kind"], on: boolean, make: () => Requirement) => onChange(on ? [...reqs.filter((r) => r.kind !== k), make()] : reqs.filter((r) => r.kind !== k));
  const tool = find("tool");
  const probe = find("probe_registered");
  const wcs = find("wcs_active");
  const passed = new Set(reqs.flatMap((r) => (r.kind === "op_passed" ? [r.op] : [])));
  const earlier = process.ops.slice(0, index);
  const simple: [Requirement["kind"], string, string][] = [
    ["idle", "Machine idle", "Nothing else is running"],
    ["homed", "Homed", "The machine knows where it is"],
    ["preflight_passed", "Preflight passed", "The file was checked against travel and tools"],
  ];
  return (
    <div className="pv-reqs">
      <span className="lbl">Before it starts</span>
      <div className="pv-checks">
        {simple.map(([k, label, hint]) => (
          <label key={k} className="pv-check" title={hint}>
            <input type="checkbox" checked={reqs.some((r) => r.kind === k)} onChange={(e) => toggle(k, e.target.checked, () => ({ kind: k }) as Requirement)} />
            {label}
          </label>
        ))}
        <label className="pv-check">
          <input type="checkbox" checked={tool !== undefined} onChange={(e) => toggle("tool", e.target.checked, () => ({ kind: "tool", tool: 1 }))} />
          Tool in the spindle
          {tool && <NumIn className="pv-tiny" label="Tool number" value={tool.tool} onChange={(n) => onChange(reqs.map((r) => (r.kind === "tool" ? { kind: "tool", tool: Math.max(0, Math.round(n ?? 0)) } : r)))} />}
        </label>
        <label className="pv-check">
          <input type="checkbox" checked={probe !== undefined} onChange={(e) => toggle("probe_registered", e.target.checked, () => ({ kind: "probe_registered", probe: "3d" }))} />
          Probe registered
          {probe && (
            <select className="pv-in pv-tiny" aria-label="Which probe" value={probe.probe} onChange={(e) => onChange(reqs.map((r) => (r.kind === "probe_registered" ? { kind: "probe_registered", probe: e.target.value === "wired" ? "wired" : "3d" } : r)))}>
              <option value="3d">3D probe</option>
              <option value="wired">wired probe</option>
            </select>
          )}
        </label>
        <label className="pv-check">
          <input type="checkbox" checked={wcs !== undefined} onChange={(e) => toggle("wcs_active", e.target.checked, () => ({ kind: "wcs_active", wcs: process.setups.find((s) => s.id === op.setupId)?.wcs ?? "G54" }))} />
          Work origin active
          {wcs && (
            <select className="pv-in pv-tiny" aria-label="Which work origin" value={wcs.wcs} onChange={(e) => onChange(reqs.map((r) => (r.kind === "wcs_active" ? { kind: "wcs_active", wcs: e.target.value as WcsSlot } : r)))}>
              {WCS_SLOTS.map((w) => (
                <option key={w} value={w}>
                  {workOriginName(w)} ({w})
                </option>
              ))}
            </select>
          )}
        </label>
      </div>
      {earlier.length > 0 && (
        <div className="pv-checks">
          <span className="faint small">Only after these passed:</span>
          {earlier.map((o, i) => (
            <label key={o.id} className="pv-check">
              <input
                type="checkbox"
                checked={passed.has(o.id)}
                onChange={(e) => onChange(e.target.checked ? [...reqs, { kind: "op_passed", op: o.id }] : reqs.filter((r) => !(r.kind === "op_passed" && r.op === o.id)))}
              />
              {i + 1}. {o.title || o.id}
            </label>
          ))}
        </div>
      )}
    </div>
  );
}

function Gates({ op, process, index, onChange }: { op: Op; process: Process; index: number; onChange: (g: Gate[]) => void }) {
  const gates = op.passIf;
  return (
    <div className="pv-list">
      <span className="lbl">Passes if</span>
      {gates.length === 0 && <p className="pv-note">No extra checks: it passes when it finishes{op.kind === "measure" ? " and every measurement is in tolerance" : ""}.</p>}
      {gates.map((g, i) => (
        <div key={i} className="pv-named">
          <input className="pv-in pv-name" aria-label="Check label" placeholder="runout ≤ 0.05 mm" value={g.label === g.expr ? "" : g.label} onChange={(e) => onChange(gates.map((x, j) => (j === i ? { ...x, label: e.target.value || x.expr } : x)))} />
          <ExprIn label="Check expression" value={g.expr} process={process} index={index} placeholder="magnitude <= 0.05" onChange={(v) => onChange(gates.map((x, j) => (j === i ? { label: x.label === x.expr ? v : x.label, expr: v } : x)))} />
          <button type="button" className="ghost small" aria-label="Remove check" onClick={() => onChange(gates.filter((_, j) => j !== i))}>
            ✕
          </button>
        </div>
      ))}
      <button type="button" className="small pv-add" onClick={() => onChange([...gates, { label: "", expr: "" }])}>
        + Add a check
      </button>
    </div>
  );
}

// ---------------------------------------------------------------------------
// The form
// ---------------------------------------------------------------------------

function Field({ label, children, wide, hint }: { label: string; children: ReactNode; wide?: boolean; hint?: string }) {
  return (
    <label className={`pv-field${wide ? " pv-wide" : ""}`} title={hint}>
      <span className="lbl">{label}</span>
      {children}
    </label>
  );
}

function KindFields({ op, process, index, part, onChange }: { op: Op; process: Process; index: number; part: PartDetail; onChange: (op: Op) => void }) {
  const earlier = earlierValues(process, index);
  switch (op.kind) {
    case "cut": {
      const files = gcodeFiles(part);
      return (
        <>
          <div className="pv-grid">
            <Field label="G-code file" wide>
              <select className="pv-in mono" value={op.file} onChange={(e) => onChange({ ...op, file: e.target.value })}>
                {op.file === "" && <option value="">Pick a file…</option>}
                {op.file !== "" && !files.includes(op.file) && <option value={op.file}>{op.file} (not in this Part)</option>}
                {files.map((f) => (
                  <option key={f} value={f}>
                    {f}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Only lines (optional)" hint="Run part of the file, e.g. one tool's section">
              <span className="pv-inline">
                <NumIn label="From line" placeholder="from" value={op.segment?.from} onChange={(n) => onChange({ ...op, segment: n === undefined ? undefined : { from: n, to: op.segment?.to ?? n } })} />
                <NumIn label="To line" placeholder="to" value={op.segment?.to} onChange={(n) => onChange({ ...op, segment: n === undefined || !op.segment ? op.segment : { ...op.segment, to: n } })} />
              </span>
            </Field>
          </div>
          {files.length === 0 && <p className="pv-note warn-t">This Part has no G-code files yet. Add them to the Part's repo, then pick one here.</p>}
          <p className="pv-note">You press Start; the controller checks travel and tools first, selects the setup's work origin, and runs the file as committed in the Part.</p>
          <FeatureList title="Should hold after it (optional)" empty="Sizes this cut should leave. A Measure step after it asks for them." features={op.expect} onChange={(expect) => onChange({ ...op, expect })} />
          <span className="lbl">Values the file stores (optional)</span>
          <p className="pv-note">For a probe file that saves its touches in work origins: name each one. They are read back when the file ends and show on the traveler.</p>
          <StoredList stores={op.stores} onChange={(stores) => onChange({ ...op, stores })} />
        </>
      );
    }
    case "probe":
      return (
        <>
          <RoutineSpec spec={op} title={op.title} verb="probes" onChange={(s) => onChange({ ...op, routine: s.routine, params: s.params, plan: s.plan })} />
          <span className="lbl">Outputs (values later steps can use)</span>
          <NamedExprs entries={op.outputs} labels={op.labels} onLabels={(labels) => onChange({ ...op, labels })} process={process} index={index} nameLabel="Output key" addLabel="+ Add an output" onChange={(outputs) => onChange({ ...op, outputs })} />
          <ValueHelp own={ownValues(op).filter((v) => !(v.ref in op.outputs))} earlier={earlier} intro="An output is worked out from what the probe recorded, e.g. axis_z = topZ - 16.265. Later steps use it as" />
          <p className="pv-note mono">{op.id}.output_name</p>
        </>
      );
    case "manual":
      return (
        <>
          <Checklist items={op.checklist} onChange={(checklist) => onChange({ ...op, checklist })} />
          <SetsOrigin op={op} process={process} onChange={onChange} />
        </>
      );
    case "measure":
      return (
        <>
          <FeatureList title="Measurements" empty="Add what to measure." features={op.features} onChange={(features) => onChange({ ...op, features })} />
          <p className="pv-note">
            The person types each value; out of tolerance stops the run with retry, override or scrap. Later steps use them as <span className="mono">{op.id}.name</span>.
          </p>
        </>
      );
    case "adjust":
      return (
        <>
          <div className="pv-list">
            <span className="lbl">Offset changes</span>
            {op.changes.map((c, i) => (
              <div key={i} className="pv-named">
                <input
                  className="pv-in mono pv-name"
                  aria-label="Offset to change"
                  list="pv-offset-targets"
                  placeholder="G54.Z"
                  value={c.target}
                  onChange={(e) => onChange({ ...op, changes: op.changes.map((x, j) => (j === i ? { ...x, target: e.target.value, label: x.label === x.target ? e.target.value : x.label } : x)) })}
                />
                <span className="faint">changes by</span>
                <ExprIn label="How to work it out" value={c.expr} process={process} index={index} placeholder="-(op50.thickness - 6) / 2" onChange={(v) => onChange({ ...op, changes: op.changes.map((x, j) => (j === i ? { ...x, expr: v } : x)) })} />
                <button type="button" className="ghost small" aria-label="Remove change" onClick={() => onChange({ ...op, changes: op.changes.filter((_, j) => j !== i) })}>
                  ✕
                </button>
              </div>
            ))}
            <datalist id="pv-offset-targets">
              {WCS_SLOTS.flatMap((w) => ["X", "Y", "Z"].map((a) => <option key={`${w}.${a}`} value={`${w}.${a}`} />))}
            </datalist>
            <button type="button" className="small pv-add" onClick={() => onChange({ ...op, changes: [...op.changes, { target: "", expr: "", label: "" }] })}>
              + Add a change
            </button>
          </div>
          <ValueHelp own={[]} earlier={earlier} intro="Worked out on each piece from earlier values, and shown as a before/after diff that you approve before anything is written. It's a relative change (G10 L20 from where the machine is), never an absolute overwrite." />
        </>
      );
    case "align":
      return (
        <>
          <span className="lbl">Each round, measure with</span>
          <RoutineSpec spec={op.measure} title={op.title} verb="measures" onChange={(measure) => onChange({ ...op, measure })} />
          <div className="pv-grid">
            <Field label="Error size" wide>
              <ExprIn label="Error size" value={op.error.magnitude} process={process} index={index} onChange={(v) => onChange({ ...op, error: { ...op.error, magnitude: v } })} />
            </Field>
            <Field label="High-side angle (optional)" wide>
              <ExprIn label="High-side angle" value={op.error.angleDeg ?? ""} process={process} index={index} onChange={(v) => onChange({ ...op, error: { ...op.error, angleDeg: v.trim() === "" ? undefined : v } })} />
            </Field>
            <Field label="Unit">
              <select className="pv-in" value={op.error.unit} onChange={(e) => onChange({ ...op, error: { ...op.error, unit: e.target.value === "deg" ? "deg" : "mm" } })}>
                <option value="mm">mm</option>
                <option value="deg">°</option>
              </select>
            </Field>
            <Field label="Most rounds">
              <NumIn label="Most rounds" value={op.maxRounds} onChange={(n) => onChange({ ...op, maxRounds: Math.max(1, Math.min(50, Math.round(n ?? 1))) })} />
            </Field>
            <Field label="What to tell the person each round" wide>
              <input className="pv-in" value={op.instruction} onChange={(e) => onChange({ ...op, instruction: e.target.value })} />
            </Field>
            <Field label="Move that shows the high side (optional)" wide hint="Run before each instruction, e.g. G0 A{angle}">
              <input className="pv-in mono" value={op.present ?? ""} onChange={(e) => onChange({ ...op, present: e.target.value.trim() === "" ? undefined : e.target.value })} />
            </Field>
          </div>
          <ValueHelp own={ownValues(op)} earlier={earlier} intro="Put values in the instruction with braces, e.g. {magnitude} or {angle}. It stops when the pass-if checks hold, or when you say it's done." />
        </>
      );
    case "check":
      return (
        <div className="pv-grid">
          <Field label="Question (yes or no)" wide>
            <input className="pv-in" placeholder="e.g. Is the probe cable plugged in?" value={op.question} onChange={(e) => onChange({ ...op, question: e.target.value })} />
          </Field>
          <Field label="Who answers">
            <select className="pv-in" value={op.method} onChange={(e) => onChange({ ...op, method: e.target.value === "camera" ? "camera" : "human" })}>
              <option value="human">You</option>
              <option value="camera">Camera, then you confirm</option>
            </select>
          </Field>
        </div>
      );
  }
}

export function StepForm({ op, index, process, part, problems, onChange }: { op: Op; index: number; process: Process; part: PartDetail; problems: string[] | undefined; onChange: (op: Op) => void }) {
  const target = useRef<InsertTarget | undefined>(undefined);
  const setup = process.setups.find((s) => s.id === op.setupId);
  const [more, setMore] = useState(op.requires.length > 0 || op.passIf.length > 0);
  return (
    <InsertCtx.Provider value={{ target }}>
      <div className="pv-form">
        <ProblemList items={problems} />
        <div className="pv-grid">
          <Field label="Step name" wide>
            <input className="pv-in" aria-label="Step name" value={op.title} onChange={(e) => onChange({ ...op, title: e.target.value })} />
          </Field>
          <Field label="Kind">
            <select className="pv-in" aria-label="Kind" value={op.kind} onChange={(e) => onChange(changeKind(op, e.target.value as OpKind, setup, gcodeFiles(part)))}>
              {KIND_ORDER.map((k) => (
                <option key={k} value={k}>
                  {KIND_INFO[k].label}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Setup">
            <select className="pv-in" aria-label="Setup" value={op.setupId ?? ""} onChange={(e) => onChange({ ...op, setupId: e.target.value === "" ? undefined : e.target.value })}>
              {process.setups.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name} · {s.wcs}
                </option>
              ))}
              <option value="">No setup (bench, off the machine)</option>
            </select>
          </Field>
        </div>
        <KindFields op={op} process={process} index={index} part={part} onChange={onChange} />
        <div className="pv-more">
          <button type="button" className="link small" aria-expanded={more} onClick={() => setMore(!more)}>
            {more ? "▾" : "▸"} Before it starts, and passes if{op.requires.length + op.passIf.length > 0 ? ` (${op.requires.length + op.passIf.length})` : ""}
          </button>
          {more && (
            <>
              <Requirements op={op} process={process} index={index} onChange={(requires) => onChange({ ...op, requires })} />
              <Gates op={op} process={process} index={index} onChange={(passIf) => onChange({ ...op, passIf })} />
              {op.kind !== "probe" && op.kind !== "align" && op.passIf.length > 0 && <ValueHelp own={ownValues(op)} earlier={earlierValues(process, index)} intro="Checks can use this step's values and earlier ones." />}
            </>
          )}
        </div>
        <Field label="Notes (shown with the step)" wide>
          <textarea className="pv-in" rows={2} value={op.notes ?? ""} onChange={(e) => onChange({ ...op, notes: e.target.value.trim() === "" ? undefined : e.target.value })} />
        </Field>
        <p className="pv-note">
          Step id <span className="mono">{op.id}</span>: later steps refer to its values as <span className="mono">{op.id}.name</span>.
        </p>
      </div>
    </InsertCtx.Provider>
  );
}
