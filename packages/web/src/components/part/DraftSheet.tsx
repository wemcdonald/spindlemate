import { useEffect, useRef, useState, type ReactNode } from "react";
import type { ProcessDraft, ScannedFile, SessionItem } from "@spindlemate/protocol";
import { useProjectStore } from "../../projectStore.ts";
import { useStore } from "../../store.ts";
import { openConcept, openDraftSheet, showPartSection, shownDraftId, useUi, type DraftSource } from "../../ui.ts";
import { send } from "../../ws.ts";
import { Icon } from "../shell/icons.tsx";
import { draftEdited, forgetDraftEdits, noteDraftEdit } from "./draftEdits.ts";
import { clock } from "./draftModel.ts";
import { cancelDraftRequest, requestDraft, useDraftRequest } from "./draftRequest.ts";
import { DraftReview } from "./DraftReview.tsx";
import {
  clickRow,
  defaultAnchor,
  fileFacts,
  foundGroups,
  inSpan,
  leftOutRows,
  leftOutText,
  notFetched,
  rangeRows,
  sameSpan,
  savesText,
  sheetTitle,
  sourceLine,
  type Span,
} from "./sheetModel.ts";
import "./part.css";
import "./draftSheet.css";

/** How long the span waits for more clicks before the server re-drafts it. */
const REDRAFT_MS = 450;

// ---------------------------------------------------------------------------
// Escape
// ---------------------------------------------------------------------------

function typing(t: EventTarget | null): boolean {
  if (!(t instanceof HTMLElement)) return false;
  if (t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable) return true;
  return t.tagName === "INPUT" && !["button", "checkbox", "radio", "range", "submit", "reset"].includes((t as HTMLInputElement).type);
}

/**
 * Escape closes the sheet (via `fn`), consumed so the app-wide Esc = feed hold and the Part drawer
 * under the sheet don't also act on it. Capture phase, so it runs before those; it steps aside
 * while typing in a field and while something drawn over the sheet (a popover, the palette, the
 * concept card) should take the key.
 */
function useSheetEscape(fn: () => void): void {
  const cb = useRef(fn);
  cb.current = fn;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || typing(e.target)) return;
      const ui = useUi.getState();
      if (ui.paletteOpen || ui.conceptOpen || document.querySelector(".popover")) return;
      e.preventDefault();
      cb.current();
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, []);
}

// ---------------------------------------------------------------------------
// Small pieces
// ---------------------------------------------------------------------------

/** Text with `backticked` names set in mono. */
function Code({ text }: { text: string }) {
  return (
    <>
      {text.split("`").map((p, i) =>
        i % 2 === 1 ? (
          <span key={i} className="mono">
            {p}
          </span>
        ) : (
          p
        ),
      )}
    </>
  );
}

/** A timeline row's text with the file or the typed line in mono. */
function EventText({ text }: { text: string }) {
  const played = /^Played (\S+)(.*)$/.exec(text);
  if (played)
    return (
      <>
        Played <span className="mono">{played[1]}</span>
        {played[2]}
      </>
    );
  const mdi = /^MDI (.+)$/.exec(text);
  if (mdi)
    return (
      <>
        MDI <span className="mono">{mdi[1]}</span>
      </>
    );
  return <>{text}</>;
}

function FileCard({ f }: { f: ScannedFile }) {
  const nf = notFetched(f);
  return (
    <li className={`ds-file k-${f.kind}${nf ? " nf" : ""}`}>
      <b className="mono" title={f.path}>
        {f.path}
      </b>
      {nf && <span className="ds-tag">not fetched</span>}
      <small>{fileFacts(f)}</small>
    </li>
  );
}

function Found({ d }: { d: ProcessDraft }) {
  const g = foundGroups(d);
  const rd = d.found?.readme;
  return (
    <>
      <h3 className="lbl ds-k">What I found</h3>
      {g.programs.length === 0 && g.models.length === 0 && <p className="pv-note">No G-code files or models in the repo.</p>}
      {g.programs.length > 0 && (
        <ul className="ds-files" aria-label="G-code files">
          {g.programs.map((f) => (
            <FileCard key={f.path} f={f} />
          ))}
        </ul>
      )}
      {g.models.length > 0 && (
        <ul className="ds-files" aria-label="Models">
          {g.models.map((f) => (
            <FileCard key={f.path} f={f} />
          ))}
        </ul>
      )}
      {g.other.length > 0 && (
        <p className="ds-other">
          Also here: <span className="mono">{g.other.map((f) => f.path).join(", ")}</span>
        </p>
      )}
      {rd && (
        <>
          <h3 className="lbl ds-k">
            {rd.path}
            {rd.heading ? ` · "${rd.heading}"` : ""}
          </h3>
          <ol className="ds-readme" aria-label={`${rd.path}, the lines used`}>
            {rd.lines.map((l) => (
              <li key={l.n} className={l.used ? "used" : undefined} title={l.used ? "Used for a step" : undefined}>
                <span className="n mono" aria-label={`line ${l.n}${l.used ? ", used" : ""}`}>
                  {l.n}
                </span>
                <span>{l.text}</span>
              </li>
            ))}
          </ol>
        </>
      )}
    </>
  );
}

function dayLabel(at: number): string {
  const d = new Date(at);
  return d.toDateString() === new Date().toDateString() ? "today" : d.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" });
}

function Timeline({ items, span, onPick }: { items: SessionItem[]; span: Span | undefined; onPick: (index: number, shift: boolean) => void }) {
  const list = useRef<HTMLOListElement>(null);
  // start with the span in view
  useEffect(() => {
    list.current?.querySelector(".ds-ev.in")?.scrollIntoView({ block: "nearest" });
  }, []);
  const first = items.find((it) => inSpan(it, span)) ?? items[0];
  return (
    <>
      <h3 className="lbl ds-k">Your session · {first ? dayLabel(first.at) : "today"}</h3>
      {items.length === 0 ? (
        <p className="pv-note">Nothing in the journal for today.</p>
      ) : (
        <ol className="ds-tl" ref={list} aria-label="Your session">
          {items.map((it, i) => {
            const on = inSpan(it, span);
            return (
              <li key={it.id}>
                <button
                  type="button"
                  role="checkbox"
                  aria-checked={on}
                  className={`ds-ev${on ? " in" : ""}${it.minor ? " minor" : ""}${it.kind === "gap" ? " gap" : ""}${it.flagged ? " flag" : ""}`}
                  title={on ? "In the steps. Click to move the nearer end past it; Shift-click for a range." : "Not in the steps. Click to move the nearer end here; Shift-click for a range."}
                  onClick={(e) => onPick(i, e.shiftKey)}
                >
                  <i className="ds-cb" aria-hidden="true">
                    {on && <Icon.check />}
                  </i>
                  <span className="ds-tm mono">{clock(it.at)}</span>
                  <span className="ds-ev-t">
                    <EventText text={it.text} />
                    {it.detail && <small>{it.detail}</small>}
                  </span>
                </button>
              </li>
            );
          })}
        </ol>
      )}
      <p className="pv-note ds-hint">Tick a row to move the nearer end of the span to it. Shift-click to set a range.</p>
    </>
  );
}

// ---------------------------------------------------------------------------
// The sheet
// ---------------------------------------------------------------------------

/** Close the sheet and drop the draft on the server (nothing was saved). */
function discard(draftId: string): void {
  send({ type: "draftDiscard", draftId });
  forgetDraftEdits(draftId);
  openDraftSheet(undefined);
}

/**
 * The draft sheet (M3 / M4), over the Instrument and Bed columns while the Copilot stays beside
 * it; full screen on a phone. Left: what the scan found (repo) or the session timeline with the
 * span to save (session). Right: the steps (DraftReview). Header: Discard / Save Part; footer:
 * what saving writes and what was left out.
 */
export function DraftSheet({ draftId }: { draftId: string }) {
  const draft = useProjectStore((s) => s.drafts[draftId]);
  const parts = useProjectStore((s) => s.parts);
  const part = useProjectStore((s) => s.part);
  const err = useProjectStore((s) => (s.draftError?.draftId === draftId ? s.draftError : undefined));
  const off = useStore((s) => s.link !== "open");
  const [confirm, setConfirm] = useState(false);
  const [saving, setSaving] = useState(false);
  const [pane, setPane] = useState<"left" | "steps">("steps");
  const [showLeft, setShowLeft] = useState(false);
  const [name, setName] = useState(draft?.name ?? "");
  const nameFocused = useRef(false);
  // the span: shown at once, sent after a pause; "Redrafting…" until the server's draft is back
  const [localSel, setLocalSel] = useState<Span | undefined>(undefined);
  const [redrafting, setRedrafting] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const sent = useRef<{ sel: Span; draft: ProcessDraft } | undefined>(undefined);
  const anchor = useRef<number | undefined>(undefined);
  const keep = useRef<HTMLButtonElement>(null);

  // the copilot reads the draft this sheet shows
  useEffect(() => {
    send({ type: "draftShown", draftId });
    return () => send({ type: "draftShown", draftId: undefined });
  }, [draftId]);
  useEffect(() => () => clearTimeout(timer.current), []);

  // follow the server's name (a re-draft keeps it; the copilot may rename) unless typing
  useEffect(() => {
    if (draft && !nameFocused.current) setName(draft.name);
  }, [draft?.name]); // eslint-disable-line react-hooks/exhaustive-deps

  // the re-drafted span came back
  useEffect(() => {
    const s = sent.current;
    if (!s || !draft || draft === s.draft || !sameSpan(draft.selection, s.sel)) return;
    sent.current = undefined;
    if (timer.current === undefined) {
      setLocalSel(undefined);
      setRedrafting(false);
    }
  }, [draft]);

  // a failed save or re-draft: stop waiting, show why
  useEffect(() => {
    if (!err) return;
    setSaving(false);
    if (sent.current) {
      sent.current = undefined;
      setRedrafting(false);
      setLocalSel(undefined);
    }
  }, [err]);

  useEffect(() => {
    if (confirm) keep.current?.focus();
  }, [confirm]);

  const close = () => {
    if (confirm) {
      setConfirm(false);
      return;
    }
    // changed here, or by the copilot on request: its edits cite it with the time they were made
    // (the copilot's first reading of a repo cites it without one), and its answers are answers
    const byCopilot = (d: ProcessDraft) => d.ops.some((o) => o.source.some((s) => s.kind === "copilot" && s.at !== undefined)) || d.questions.some((q) => q.answer !== undefined);
    const changed = draft && (draftEdited(draft.id) || byCopilot(draft));
    if (changed) {
      setConfirm(true);
      return;
    }
    discard(draftId);
  };
  useSheetEscape(close);

  if (!draft) {
    return (
      <SheetFrame title="Draft" sub={undefined} onClose={() => openDraftSheet(undefined)}>
        <div className="ds-state" role="status">
          <h3>This draft is gone</h3>
          <p>It was saved or discarded, or the controller restarted. Ask for it again from the Part or the suggestion.</p>
          <div className="pv-acts">
            <button onClick={() => openDraftSheet(undefined)}>Close</button>
          </div>
        </div>
      </SheetFrame>
    );
  }

  const d = draft;
  const session = d.origin.kind === "session";
  const newPart = d.partId === undefined;
  const span = localSel ?? d.selection;
  const nameOk = name.trim() !== "";
  const hasBrief = !!part && part.id === d.partId && part.files.some((f) => f.path === (part.manifest.brief ?? "PART.md"));
  const leftOut = leftOutText(d);
  const outRows = session ? leftOutRows({ ...d, selection: span }) : [];

  const commitName = () => {
    const n = name.trim();
    const cur = useProjectStore.getState().drafts[d.id];
    if (!cur || n === "" || n === cur.name) return;
    const next = { ...cur, name: n };
    noteDraftEdit(d.id);
    useProjectStore.setState((s) => ({ drafts: { ...s.drafts, [next.id]: next } }));
    send({ type: "draftUpdate", draft: next });
  };

  const commitSpan = (sel: Span) => {
    timer.current = undefined;
    const cur = useProjectStore.getState().drafts[d.id];
    if (!cur) return;
    const next = { ...cur, selection: sel };
    sent.current = { sel, draft: next };
    // the store holds the new span too, so step edits made meanwhile don't send the old one back
    useProjectStore.setState((s) => ({ drafts: { ...s.drafts, [next.id]: next } }));
    send({ type: "draftUpdate", draft: next });
  };

  const pick = (index: number, shift: boolean) => {
    const items = d.timeline ?? [];
    const next = shift ? rangeRows(items, anchor.current ?? defaultAnchor(items, span, index), index) : clickRow(items, span, index);
    if (!shift) anchor.current = index;
    if (!next || sameSpan(next, span)) return;
    noteDraftEdit(d.id);
    setLocalSel(next);
    setRedrafting(true);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => commitSpan(next), REDRAFT_MS);
  };

  const save = () => {
    if (!nameOk || saving || redrafting) return;
    commitName();
    useProjectStore.setState({ draftError: undefined });
    setSaving(true);
    send({ type: "draftSave", draftId: d.id });
  };

  const saveBlock = off ? "Not connected" : !nameOk ? "Give the Part a name first" : redrafting ? "Wait for the steps to be redrafted" : undefined;

  return (
    <div className={`ds ${session ? "ds-session" : "ds-repo"}`}>
      <header className="ds-h">
        <h2 id="ds-title">{sheetTitle(d)}</h2>
        {newPart ? (
          <label className="ds-name">
            <span>Part name</span>
            <input
              className="pv-in"
              value={name}
              aria-invalid={!nameOk || undefined}
              placeholder="Give it a name"
              onFocus={() => (nameFocused.current = true)}
              onBlur={() => {
                nameFocused.current = false;
                commitName();
              }}
              onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") commitName();
                if (e.key === "Escape") {
                  e.preventDefault();
                  setName(d.name);
                  (e.target as HTMLInputElement).blur();
                }
              }}
            />
          </label>
        ) : null}
        <span className="ds-src mono">{sourceLine({ ...d, selection: span }, parts)}</span>
        <span className="chip warn ds-chip">Draft · nothing saved yet</span>
        {redrafting && (
          <span className="ds-busy" role="status">
            <i aria-hidden="true" />
            Redrafting…
          </span>
        )}
        <span className="sp" />
        <button className="ghost" onClick={() => discard(d.id)} title="Close the sheet and drop this draft">
          Discard
        </button>
        <button className="primary" disabled={saveBlock !== undefined || saving} title={saveBlock} onClick={save}>
          {saving ? "Saving…" : "Save Part"}
        </button>
      </header>
      {confirm && (
        <div className="ds-confirm" role="alertdialog" aria-labelledby="ds-confirm-t">
          <span id="ds-confirm-t">
            <b>Close and discard this draft?</b> Your changes to it aren't saved.
          </span>
          <span className="sp" />
          <button ref={keep} className="small" onClick={() => setConfirm(false)}>
            Keep editing
          </button>
          <button className="small danger" onClick={() => discard(d.id)}>
            Discard
          </button>
        </div>
      )}
      {err && (
        <div className="ds-err" role="alert">
          <b>{saving ? "Couldn't save." : "That didn't work."}</b> {err.message}
          <span className="sp" />
          <button className="small ghost" onClick={() => useProjectStore.setState({ draftError: undefined })}>
            Dismiss
          </button>
        </div>
      )}
      {!nameOk && newPart && <div className="ds-err soft">Give the Part a name to save it.</div>}
      <div className="seg ds-seg" role="tablist" aria-label="Sheet sections">
        <button role="tab" aria-selected={pane === "left"} className={pane === "left" ? "on" : undefined} onClick={() => setPane("left")}>
          {session ? "Session" : "Found"}
        </button>
        <button role="tab" aria-selected={pane === "steps"} className={pane === "steps" ? "on" : undefined} onClick={() => setPane("steps")}>
          Steps
        </button>
      </div>
      <div className={`ds-b show-${pane}`}>
        <section className="ds-left" aria-label={session ? "Your session" : "What I found"}>
          {session ? <Timeline items={d.timeline ?? []} span={span} onPick={pick} /> : <Found d={d} />}
        </section>
        <section className={`ds-right${redrafting ? " busy" : ""}`} aria-label="Steps" aria-busy={redrafting}>
          <DraftReview draft={d} hideLeftOut />
        </section>
      </div>
      {showLeft && (leftOut || outRows.length > 0) && (
        <div className="ds-out" role="region" aria-label="Left out">
          <ul>
            {outRows.length > 0
              ? outRows.map((it) => (
                  <li key={it.id}>
                    <span className="mono faint">{clock(it.at)}</span> <EventText text={it.text} />
                    {it.detail ? <span className="faint"> · {it.detail}</span> : null}
                  </li>
                ))
              : d.leftOut.map((l) => <li key={l}>{l}</li>)}
          </ul>
        </div>
      )}
      <footer className="ds-f">
        <div className="ds-f-l">
          <p>
            <Icon.info />
            <span>
              <Code text={savesText(d, { hasBrief, processFile: part?.id === d.partId ? part?.manifest.process : undefined, briefFile: part?.id === d.partId ? part?.manifest.brief : undefined })} />
            </span>
          </p>
          {leftOut && (
            <p className="ds-f-out">
              <span>{leftOut}</span>
              <button className="link small" aria-expanded={showLeft} onClick={() => setShowLeft(!showLeft)}>
                {showLeft ? "Hide" : "Show"}
              </button>
            </p>
          )}
        </div>
        <button className="ghost small" onClick={() => openConcept()}>
          What's a Part?
        </button>
      </footer>
    </div>
  );
}

/** Header + body frame shared by the waiting, empty and gone states. */
function SheetFrame({ title, sub, onClose, children }: { title: string; sub: ReactNode; onClose: () => void; children: ReactNode }) {
  return (
    <div className="ds ds-wait">
      <header className="ds-h">
        <h2 id="ds-title">{title}</h2>
        {sub}
        <span className="chip warn ds-chip">Draft · nothing saved yet</span>
        <span className="sp" />
        <button className="ghost" onClick={onClose}>
          Close
        </button>
        <button className="primary" disabled>
          Save Part
        </button>
      </header>
      {children}
    </div>
  );
}

function Skeleton({ source }: { source: DraftSource }) {
  const rows = source === "repo" ? [0, 1, 2, 3, 4] : [0, 1, 2, 3, 4, 5, 6, 7, 8];
  return (
    <div className="ds-b ds-skel" aria-hidden="true">
      <section className="ds-left">
        <span className="ds-bar w30" />
        {rows.map((i) => (
          <span key={i} className={`ds-bar ${source === "repo" ? "card" : "row"}`} style={{ animationDelay: `${i * 70}ms` }} />
        ))}
      </section>
      <section className="ds-right">
        <span className="ds-bar w40" />
        {[3, 5].map((n, gi) => (
          <div key={gi} className="ds-bar-card">
            <span className="ds-bar head" />
            {Array.from({ length: n }, (_, i) => (
              <span key={i} className="ds-bar line" style={{ animationDelay: `${(gi * 3 + i) * 70}ms` }} />
            ))}
          </div>
        ))}
      </section>
    </div>
  );
}

/**
 * The sheet while a requested draft is on its way (a skeleton: "Reading the repo…"), or why none
 * came: nothing in the session yet, or an error.
 */
export function DraftSheetWaiting({ source }: { source: DraftSource }) {
  const pending = useDraftRequest((s) => s.pending);
  const error = useDraftRequest((s) => s.error);
  const reason = useDraftRequest((s) => s.reason);
  const last = useDraftRequest((s) => s.last);
  const title = source === "repo" ? "New Part from a repo" : "Save today as steps";
  const close = () => {
    cancelDraftRequest();
    openDraftSheet(undefined);
  };
  useSheetEscape(close);
  if (pending) {
    return (
      <SheetFrame
        title={title}
        onClose={close}
        sub={
          <span className="ds-busy" role="status">
            <i aria-hidden="true" />
            {source === "repo" ? "Reading the repo…" : "Reading your session…"}
          </span>
        }
      >
        <Skeleton source={source} />
      </SheetFrame>
    );
  }
  if (reason === "empty_session") {
    return (
      <SheetFrame title={title} sub={undefined} onClose={close}>
        <div className="ds-state" role="status">
          <SessionGlyph />
          <h3>Nothing to save yet: run a file first</h3>
          <p>The steps come from what you did on the machine: the files you ran, the probes, the offsets you set. Run a file, then come back here, or open a Part from a folder or repo instead.</p>
          <div className="pv-acts">
            <button className="primary" onClick={close}>
              Close
            </button>
            <button className="link" onClick={() => openConcept()}>
              What's a Part?
            </button>
          </div>
        </div>
      </SheetFrame>
    );
  }
  return (
    <SheetFrame title={title} sub={undefined} onClose={close}>
      <div className="ds-state" role="alert">
        <h3>Couldn't draft the steps</h3>
        <p>{error ?? "The draft didn't arrive."}</p>
        <div className="pv-acts">
          {last && (
            <button className="primary" onClick={() => requestDraft(last)}>
              Try again
            </button>
          )}
          <button onClick={close}>Close</button>
        </div>
      </div>
    </SheetFrame>
  );
}

/** A small timeline mark for the empty session. */
function SessionGlyph() {
  return (
    <svg className="ds-glyph" viewBox="0 0 120 40" aria-hidden="true">
      <path d="M8 20h104" className="g-line" />
      {[14, 38, 62, 86].map((x, i) => (
        <rect key={x} x={x} y={13} width={18} height={14} rx={3.5} className={i === 3 ? "g-next" : "g-ev"} />
      ))}
    </svg>
  );
}

// ---------------------------------------------------------------------------
// After a save: close the sheet, open the Part on its Steps
// ---------------------------------------------------------------------------

/** Show the Part's Steps once the Part is open (the server opens a new one itself). */
function showStepsWhenOpen(partId: string): void {
  if (useProjectStore.getState().openPartId === partId) {
    showPartSection("steps");
    return;
  }
  const unsub = useProjectStore.subscribe((s) => {
    if (s.openPartId !== partId) return;
    unsub();
    clearTimeout(t);
    showPartSection("steps");
  });
  const t = setTimeout(unsub, 15_000);
}

useProjectStore.subscribe((s, prev) => {
  const saved = s.draftSaved;
  if (!saved || saved === prev.draftSaved) return;
  forgetDraftEdits(saved.draftId);
  if (shownDraftId() !== saved.draftId) return;
  openDraftSheet(undefined);
  // a run going on in another Part keeps the screen; the server's notice says where the new Part is
  if (Object.values(s.runs).some((r) => r.status === "active" && r.partId !== saved.partId)) return;
  if (s.openPartId !== saved.partId) send({ type: "partOpen", partId: saved.partId });
  showStepsWhenOpen(saved.partId);
});
