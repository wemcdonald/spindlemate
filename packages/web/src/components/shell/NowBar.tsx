import { type PointerEvent as ReactPointerEvent, useEffect, useLayoutEffect, useRef, useState } from "react";
import { goToBlock, type Plan, type Run } from "@spindlemate/protocol";
import { useMotionBlock, useNow } from "../../live.ts";
import { stopAll } from "../../machine.ts";
import { planActions, usePlanActive } from "../../plans.ts";
import { useActiveRun, useProjectStore } from "../../projectStore.ts";
import { useStore } from "../../store.ts";
import { openPartView, openTab, setPartDrawer, useUi } from "../../ui.ts";
import { send } from "../../ws.ts";
import { FileChips, FileIcon, useLoaded, YouNext } from "../job/JobStrip.tsx";
import { currentPiece, nextHumanStep, opSegments, type OpSegment } from "../job/jobInfo.ts";
import { parkOffered } from "../job/park.ts";
import { PartMenu } from "../job/PartMenu.tsx";
import { RunFileButton } from "../job/RunFile.tsx";
import { Popover, useEscape } from "./Popover.tsx";
import { ActionButton, attentionItems, type AttentionItem } from "./Attention.tsx";
import { Icon } from "./icons.tsx";
import { SuggestionsBulb } from "./Suggestions.tsx";
import { Band, LivePill, PhoneMenu, StopButton } from "./TopBar.tsx";
import "../run/run.css";

/**
 * The Now bar: the one place to act. Left, the Part and how far through it you are (or the loaded
 * file). Middle, the one thing happening or waiting. Right, that thing's buttons; anything else open
 * waits under "N more waiting". The plan card, the job strip and the Part's tabs show state and point
 * here instead of repeating the buttons.
 */

/** Publish the bar's height as --attn-h, so toasts stack below it instead of over its buttons. */
function useBarHeight(shown: boolean) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    const root = document.documentElement;
    const set = () => root.style.setProperty("--attn-h", `${el ? el.offsetHeight : 0}px`);
    set();
    if (!el || typeof ResizeObserver === "undefined") return () => root.style.setProperty("--attn-h", "0px");
    const ro = new ResizeObserver(set);
    ro.observe(el);
    return () => {
      ro.disconnect();
      root.style.setProperty("--attn-h", "0px");
    };
  }, [shown]);
  return ref;
}

function Segments({ segs, wide }: { segs: OpSegment[]; wide?: boolean }) {
  return (
    <span className={`nb-segs ${wide ? "wide" : ""}`} aria-hidden="true">
      {segs.map((g) => (
        <i key={g.opId} className={`${g.state} ${g.newSetup ? "brk" : ""}`} title={`${g.label} ${g.title}: ${g.state}${g.note ? ` · ${g.note}` : ""}`} />
      ))}
    </span>
  );
}

/**
 * Where you are in the open Part: name, piece, setup, step k of n. The name is the menu of Parts
 * (switch, or close this one); the button beside it shows and hides this one's steps.
 */
function PartContext({ partId, onOpen }: { partId: string; /** phone: show the Part's own section */ onOpen?: (() => void) | undefined }) {
  const name = useProjectStore((s) => s.part?.name ?? s.parts.find((p) => p.id === partId)?.name);
  const active = useActiveRun();
  const run = active?.partId === partId ? active : undefined;
  const process = useProjectStore((s) => (run ? s.processes[run.processId] : undefined));
  const drawer = useUi((s) => s.partDrawer);
  const segs = run && process ? opSegments(run, process) : [];
  const done = segs.filter((g) => g.state === "done" || g.state === "skipped").length;
  const curIdx = segs.findIndex((g) => g.state === "current");
  const cur = curIdx >= 0 ? segs[curIdx] : segs.find((g) => g.state === "pending");
  const setupNo = cur && process ? process.setups.findIndex((s) => s.id === process.ops.find((o) => o.id === cur.opId)?.setupId) + 1 : 0;
  const sub = run ? `piece ${currentPiece(run)} of ${run.quantity}${setupNo > 0 && process ? ` · setup ${setupNo} of ${process.setups.length}` : ""}` : "no run yet";
  return (
    <div className={`nb-part ${drawer ? "on" : ""}`}>
      <PartMenu className="nb-pmenu ghost" title="Switch to another Part, or close this one">
        <span className="nb-pn">
          <b>{name ?? "Part"}</b>
          <span>{sub}</span>
        </span>
      </PartMenu>
      <div className="nb-where" title={segs.length > 0 ? `${done} of ${segs.length} steps done` : undefined}>
        {segs.length > 0 && <Segments segs={segs} />}
        {cur && (
          <span className="nb-step">
            <span>
              step {segs.indexOf(cur) + 1} of {segs.length}
            </span>
            <b>
              {cur.label} {cur.title}
            </b>
          </span>
        )}
      </div>
      {onOpen ? (
        <button className="small nb-steps" onClick={onOpen}>
          Steps & details
        </button>
      ) : (
        <button className="small nb-steps" aria-expanded={drawer} title={drawer ? "Hide the Part's steps (Esc)" : "Show the Part's steps, setups and runs above the bed"} onClick={() => setPartDrawer(!drawer)}>
          {drawer ? "Hide steps" : "Steps & details"}
        </button>
      )}
    </div>
  );
}

/** Nothing waiting: the Part's next human step, or the loaded file and Run. */
function Idle({ partId }: { partId: string | undefined }) {
  const loaded = useLoaded();
  const hasParts = useProjectStore((s) => s.parts.length > 0);
  const active = useActiveRun();
  const run = partId !== undefined && active?.partId === partId ? active : undefined;
  const process = useProjectStore((s) => (run ? s.processes[run.processId] : undefined));
  const requests = useProjectStore((s) => s.humanRequests);
  const now = useNow();
  if (partId !== undefined) {
    if (run?.status === "paused") {
      const op = run.cursor ? process?.ops.find((o) => o.id === run.cursor?.opId) : undefined;
      return (
        <>
          <div className="nb-now idle">
            <span className="dim small">
              <b>{run.name}</b> is paused{op ? ` at ${op.label} ${op.title}` : ""}. Nothing waits while it's set aside.
            </span>
          </div>
          <div className="nb-acts">
            <button className="small primary" title="Carry on with the run where it stopped" onClick={() => send({ type: "runStart", runId: run.id })}>
              Resume run
            </button>
          </div>
        </>
      );
    }
    const next = run ? nextHumanStep(run, process, requests, Math.floor(now / 30000) * 30000) : undefined;
    return (
      <>
        <div className="nb-now idle">{next ? <YouNext next={next} /> : <span className="dim small">{run ? "Nothing waiting for you" : "No run yet: start one in Steps & details, under Runs"}</span>}</div>
      </>
    );
  }
  if (!loaded) {
    return (
      <>
        <div className="nb-now idle">
          <span className="nb-file">
            <FileIcon />
            <b className="job-none">No file loaded</b>
            <span className="dim small">
              <button className="link" onClick={() => openTab("files")}>
                pick one in Files
              </button>{" "}
              or drop G-code there
            </span>
          </span>
          <PartMenu className="ghost" />
        </div>
      </>
    );
  }
  return (
    <>
      <div className="nb-now idle">
        <span className="nb-file">
          <FileIcon />
          <b className="job-name mono" title={loaded.name}>
            {loaded.name}
          </b>
          {loaded.file && <FileChips file={loaded.file} />}
        </span>
        {hasParts && <PartMenu label="Parts" className="ghost" />}
      </div>
      <div className="nb-acts">
        {loaded.file && <RunFileButton file={loaded.file} label="Run ▶" className="job-run" />}
      </div>
    </>
  );
}

/** `noTitle`: the phone sheet, whose tap line above already shows the title in full (and the detail unclamped). */
function ItemText({ it, noTitle }: { it: AttentionItem; noTitle?: boolean }) {
  if (noTitle) {
    if (!it.detail && !it.stale && !it.note) return null;
    return (
      <div className="nb-now">
        {it.note && <span className="nb-note">{it.note}</span>}
        <FullDetail it={it} className="nb-detail" />
        {it.stale && <span className="nb-why">{it.stale}</span>}
      </div>
    );
  }
  return <ClampedText it={it} />;
}

/** The detail in full: a list when the item has one (a checklist), else the text. */
function FullDetail({ it, className }: { it: AttentionItem; className?: string }) {
  if (it.list && it.list.length > 0) {
    return (
      <ul className={`nb-list ${className ?? ""}`}>
        {it.list.map((x, i) => (
          <li key={i} className="prewrap">
            {x}
          </li>
        ))}
      </ul>
    );
  }
  return it.detail ? <div className={`dim prewrap ${className ?? ""}`}>{it.detail}</div> : null;
}

/**
 * The bar's title and detail, clamped to two lines each. When either is cut off, hovering the
 * text (mouse) or pressing "more" (touch, keyboard) shows all of it in a panel under the bar.
 */
function ClampedText({ it }: { it: AttentionItem }) {
  const box = useRef<HTMLDivElement>(null);
  const [clamped, setClamped] = useState(false);
  const [open, setOpen] = useState<false | "hover" | "pinned">(false);
  const timer = useRef<number | undefined>(undefined);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const check = () => setClamped([...el.querySelectorAll<HTMLElement>(".nb-title, .nb-detail")].some((c) => c.scrollHeight > c.clientHeight + 1));
    check();
    const ro = new ResizeObserver(check);
    ro.observe(el);
    return () => ro.disconnect();
  }, [it.title, it.detail]);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  // a new item closes the panel
  useEffect(() => setOpen(false), [it.key]);
  const later = (fn: () => void, ms: number) => {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(fn, ms);
  };
  const hoverIn = (e: ReactPointerEvent) => {
    if (e.pointerType !== "mouse" || !clamped) return;
    later(() => setOpen((o) => o || "hover"), 250);
  };
  const hoverOut = (e: ReactPointerEvent) => {
    if (e.pointerType !== "mouse") return;
    later(() => setOpen((o) => (o === "hover" ? false : o)), 200);
  };
  return (
    <div ref={box} className={`nb-now${clamped ? " nb-clamped" : ""}`} onPointerEnter={hoverIn} onPointerLeave={hoverOut}>
      <b className="prewrap nb-title">{it.title}</b>
      {it.note && <span className="nb-note">{it.note}</span>}
      {it.detail && <span className="dim nb-detail prewrap">{it.detail}</span>}
      {it.stale && <span className="nb-why">{it.stale}</span>}
      {clamped && (
        <button
          className="link nb-more"
          aria-expanded={open !== false}
          title={open ? "Hide the full text" : "Show the full text"}
          onClick={() => {
            window.clearTimeout(timer.current);
            setOpen((o) => (o === "pinned" ? false : "pinned"));
          }}
        >
          {open ? "less ▴" : "more ▾"}
        </button>
      )}
      <Popover anchor={box} open={open !== false} onClose={() => setOpen(false)} label="Full text" className="nb-full" align="start" arrow>
        <div className="nb-full-body" onPointerEnter={() => window.clearTimeout(timer.current)} onPointerLeave={hoverOut}>
          <b className="prewrap">{it.title}</b>
          {it.note && <div className="nb-note">{it.note}</div>}
          <FullDetail it={it} />
          {it.stale && <div className="nb-why">{it.stale}</div>}
        </div>
      </Popover>
    </div>
  );
}

function MoreList({ items }: { items: AttentionItem[] }) {
  return (
    <div className="attn-more" role="list" aria-label="Also waiting">
      {items.map((i) => (
        <div key={i.key} role="listitem" className={`attn-row lvl-${i.level}`}>
          <span className="ic" aria-hidden="true">
            {i.level === "info" ? "i" : "!"}
          </span>
          <div className="attn-text">
            <b>{i.title}</b> {i.note && <span className="nb-note">{i.note}</span>} {i.detail && <span className="dim">{i.detail}</span>}
            {i.stale && <div className="nb-why">{i.stale}</div>}
          </div>
          <div className="attn-acts">
            {i.actions.map((a) => (
              <ActionButton key={a.label} a={a} />
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

function Progress({ it }: { it: AttentionItem }) {
  if (!it.progress) return null;
  return (
    <>
      <div className="bar attn-bar">
        <i style={{ width: `${it.progress.pct}%` }} />
      </div>
      <span className="meta">{it.progress.meta}</span>
    </>
  );
}

/** What "Set aside" would drop now: active runs, the copilot's run requests, plans waiting on Will. */
function useSetAside() {
  const runs = useProjectStore((x) => x.runs);
  const requests = useProjectStore((x) => x.humanRequests);
  const plans = useStore((x) => x.plans);
  const job = useStore((x) => x.job.phase);
  const active: Run[] = Object.values(runs).filter((r) => r.status === "active");
  const asks = requests.filter((r) => r.kind === "mark_op").length;
  const all = Object.values(plans);
  // ended without touching the machine: proposed plans, and a plan paused at a confirm (or by a restart)
  const quiet: Plan[] = all.filter((p) => p.status === "proposed" || (p.status === "paused" && (p.pause?.kind === "confirm" || p.pause?.kind === "restarted")));
  const loud = all.filter((p) => p.status === "running" || (p.status === "paused" && !quiet.includes(p)));
  const jobBusy = job !== "idle" && job !== "done" && job !== "failed" && job !== "aborted";
  const thinking = useStore((x) => x.turnRunning);
  const codeAsks = useStore((x) => x.codeAsks.length);
  return { active, asks, quiet, loud, jobBusy, thinking, codeAsks, count: active.length + asks + quiet.length + codeAsks + (thinking ? 1 : 0) };
}

/**
 * "Set aside": Will is doing something else now. One press pauses the active runs where they are,
 * drops the copilot's waiting run requests and commands, stops its reply (so it doesn't propose
 * the next thing for what was just set aside), and ends plans that only wait on Will (proposed, or
 * paused at a confirm). It never moves or stops the machine: what is moving gets its own Stop here.
 */
function SetAside() {
  const sa = useSetAside();
  const [open, setOpen] = useState(false);
  const btn = useRef<HTMLButtonElement>(null);
  if (sa.count === 0 && sa.loud.length === 0) return null;
  const go = () => {
    send({ type: "runSetAside" });
    for (const p of sa.quiet) planActions.cancel(p.id);
    setOpen(false);
  };
  const lines = [
    ...sa.active.map((r) => `Pause "${r.name}" where it is (Resume carries on)`),
    ...(sa.asks ? [`Drop ${sa.asks} copilot request${sa.asks === 1 ? "" : "s"} to mark steps`] : []),
    ...(sa.codeAsks ? [`Don't run the ${sa.codeAsks === 1 ? "command" : `${sa.codeAsks} commands`} the copilot asked about`] : []),
    ...(sa.thinking ? ["Stop the copilot's reply (it can pick up when you ask)"] : []),
    ...sa.quiet.map((p) => (p.status === "proposed" ? `Discard plan "${p.title}" (not started)` : `Cancel plan "${p.title}" (paused, nothing moving)`)),
  ];
  return (
    <>
      <button ref={btn} className="ghost small nb-aside" aria-expanded={open} title="Doing something else? Pause what the controller is waiting on, without touching the machine" onClick={() => setOpen(!open)}>
        Set aside…
      </button>
      <Popover anchor={btn} open={open} onClose={() => setOpen(false)} label="Set aside" className="rhpop" align="end" arrow>
        <div className="rh setaside">
          <b>Doing something else now?</b>
          {lines.length > 0 ? (
            <ul className="setaside-list">
              {lines.map((l) => (
                <li key={l}>{l}</li>
              ))}
            </ul>
          ) : (
            <p className="rh-note faint">Nothing is waiting on you.</p>
          )}
          <p className="rh-note faint">This doesn't move or stop the machine. Steps already done stay done.</p>
          {lines.length > 0 && (
            <div className="btnrow">
              <button className="primary small" onClick={go}>
                Set aside
              </button>
              <button className="small ghost" onClick={() => setOpen(false)}>
                Keep it
              </button>
            </div>
          )}
          {(sa.loud.length > 0 || sa.jobBusy) && (
            <div className="setaside-stop">
              <span className="rh-note">
                {sa.loud.length > 0 ? `Plan "${sa.loud[0]!.title}" is ${sa.loud[0]!.status}` : "A job is on the machine"}: setting aside leaves it alone.
              </span>
              <div className="btnrow">
                {sa.loud.length > 0 && (
                  <button className="danger small" title="Stop the plan and halt the machine" onClick={() => { planActions.stop(); setOpen(false); }}>
                    Stop plan
                  </button>
                )}
                <button className="danger small" title="Feed hold, soft reset, and stop any plan" onClick={() => { stopAll(); setOpen(false); }}>
                  STOP machine
                </button>
              </div>
            </div>
          )}
        </div>
      </Popover>
    </>
  );
}

/**
 * A job just ended: offer to move the head out of the way. Never on its own; the button goes once
 * the head has moved (parked, jogged, or the next job).
 */
function ParkButton() {
  const phase = useStore((x) => x.job.phase);
  const endedAt = useStore((x) => x.job.endedAt);
  const status = useStore((x) => x.status);
  const homed = useStore((x) => x.homed);
  const motion = useMotionBlock();
  const planActive = usePlanActive();
  const now = useNow();
  const endedAtSpot = useRef<{ endedAt: number; x: number; y: number } | undefined>(undefined);
  const spot = status?.mpos;
  const over = phase === "done" || phase === "aborted" || phase === "failed";
  const ready = over && endedAt !== undefined && spot !== undefined && goToBlock({ state: status?.state, homed, jobActive: false }) === undefined;
  if (ready && endedAtSpot.current?.endedAt !== endedAt) endedAtSpot.current = { endedAt, x: spot.x, y: spot.y };
  const from = endedAtSpot.current;
  if (!ready || !from || planActive || !parkOffered(from, spot, now)) return null;
  return (
    <button className="small nb-park" disabled={motion !== undefined} title={motion ?? "Raise Z, then move the head to the clearance position, out of the way of the work (M496.1)"} onClick={() => send({ type: "goTo", target: "park" })}>
      Park the head
    </button>
  );
}

function DesktopBar() {
  const s = useStore();
  const partId = useProjectStore((x) => x.openPartId);
  const hasParts = useProjectStore((x) => x.parts.length > 0);
  const items = attentionItems(s);
  const [open, setOpen] = useState(false);
  const ref = useBarHeight(true);
  useEscape(open, () => setOpen(false));
  const top = items[0];
  const more = items.slice(1);
  return (
    <div ref={ref} className={`nowbar lvl-${top?.level ?? "idle"}`} role="region" aria-label="Now bar" aria-live={top?.level === "bad" ? "assertive" : "polite"}>
      {partId !== undefined ? <PartContext partId={partId} /> : top && hasParts ? <PartMenu label="Parts" className="ghost" /> : null}
      {top ? (
        <>
          <span className="ic" aria-hidden="true">
            {top.level === "info" ? "i" : "!"}
          </span>
          <ItemText it={top} />
          <Progress it={top} />
          <div className="nb-acts">
            {top.actions.map((a) => (
              <ActionButton key={a.label} a={a} />
            ))}
          </div>
        </>
      ) : (
        <Idle partId={partId} />
      )}
      {more.length > 0 && (
        <button className="chip more" aria-expanded={open} title={open ? "Hide the other waiting items" : more.map((i) => i.title).join("\n")} onClick={() => setOpen(!open)}>
          {open ? "Hide" : `${more.length} more waiting`} {open ? "▴" : "▾"}
        </button>
      )}
      <ParkButton />
      <SetAside />
      {open && more.length > 0 && <MoreList items={more} />}
    </div>
  );
}

/**
 * Phone: the top bar and the Now bar in one line. The machine's state, the question waiting and its
 * main button, STOP, and ⋯ for the rest of the top bar. Tap the question for details, progress and
 * the queue. On its side the phone has a rail on the left with the state and STOP instead.
 */
function PhoneBar({ rail }: { rail: boolean }) {
  const s = useStore();
  const partId = useProjectStore((x) => x.openPartId);
  const name = useStore((x) => x.identity?.name ?? x.identity?.host ?? "No machine");
  const items = attentionItems(s);
  const [open, setOpen] = useState(false);
  const ref = useBarHeight(true);
  useEscape(open, () => setOpen(false));
  const top = items[0];
  const primary = top ? (top.actions.find((a) => a.kind === "primary") ?? top.actions[0]) : undefined;
  const more = items.slice(1);
  const shown = open && top !== undefined;
  return (
    <div ref={ref} className={`nowbar phone lvl-${top?.level ?? "idle"}`} role="region" aria-label="Now bar" aria-live={top?.level === "bad" ? "assertive" : "polite"}>
      {!rail && <Band />}
      {top ? (
        <button className={`nb-line${shown ? " open" : ""}`} aria-expanded={shown} title={shown ? "Hide details" : "Show details"} onClick={() => setOpen(!open)}>
          <span className="ic" aria-hidden="true">
            {top.level === "info" ? "i" : "!"}
          </span>
          <b className="nb-title">{top.title}</b>
          {more.length > 0 && <span className="chip more">+{more.length}</span>}
          <span className="nb-chev" aria-hidden="true">
            {shown ? "▴" : "▾"}
          </span>
        </button>
      ) : (
        <div className="nb-line idle">
          <b className="nb-title" title={name}>
            {name}
          </b>
          <LivePill compact />
        </div>
      )}
      {top && !shown && primary && !top.read && <ActionButton a={primary} />}
      {top && !shown && top.read && (
        <button className="small" onClick={() => setOpen(true)} title="Read it first: the buttons are inside">
          Read
        </button>
      )}
      {!top && <ParkButton />}
      <SuggestionsBulb onlyWhenAny />
      {!rail && <StopButton className="lstop" />}
      <PhoneMenu />
      {top?.progress && !shown && <i className="nb-pbar" style={{ width: `${top.progress.pct}%` }} aria-hidden="true" />}
      {shown && (
        <div className="nb-sheet">
          <ItemText it={top} noTitle />
          {top.progress && (
            <div className="row">
              <Progress it={top} />
            </div>
          )}
          <div className="nb-acts">
            {top.actions.map((a) => (
              <ActionButton key={a.label} a={a} />
            ))}
          </div>
          {partId !== undefined && (
            <PartContext
              partId={partId}
              onOpen={() => {
                setOpen(false);
                openPartView();
              }}
            />
          )}
          {more.length > 0 && (
            <>
              <span className="lbl">Also waiting</span>
              <MoreList items={more} />
            </>
          )}
          <div className="nb-acts">
            <ParkButton />
            <SetAside />
          </div>
        </div>
      )}
    </div>
  );
}

export function NowBar({ phone, rail }: { phone: boolean; rail: boolean }) {
  return phone ? <PhoneBar rail={rail} /> : <DesktopBar />;
}
