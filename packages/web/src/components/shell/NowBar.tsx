import { useLayoutEffect, useRef, useState } from "react";
import { useNow } from "../../live.ts";
import { useActiveRun, useProjectStore } from "../../projectStore.ts";
import { useStore } from "../../store.ts";
import { openTab, setPartDrawer, useUi } from "../../ui.ts";
import { send } from "../../ws.ts";
import { FileChips, FileIcon, useLoaded, YouNext } from "../job/JobStrip.tsx";
import { currentPiece, nextHumanStep, opSegments, type OpSegment } from "../job/jobInfo.ts";
import { PartMenu } from "../job/PartMenu.tsx";
import { RunFileButton } from "../job/RunFile.tsx";
import { useEscape } from "./Popover.tsx";
import { ActionButton, attentionItems, type AttentionItem } from "./Attention.tsx";
import { Icon } from "./icons.tsx";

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

/** Where you are in the open Part: name, piece, setup, step k of n. Click to open the Part. */
function PartContext({ partId, compact }: { partId: string; compact: boolean }) {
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
      <button
        className="nb-ptoggle"
        aria-expanded={drawer}
        aria-label={drawer ? "Collapse the Part view" : "Expand the Part view"}
        title={drawer ? "Hide the Part" : `Show the Part: ${done} of ${segs.length} steps done`}
        onClick={() => setPartDrawer(!drawer)}
      >
        <span className="nb-pn">
          <b>{name ?? "Part"}</b>
          <span>{sub}</span>
        </span>
        {!compact && segs.length > 0 && <Segments segs={segs} />}
        {!compact && cur && (
          <span className="nb-step">
            <span>
              step {segs.indexOf(cur) + 1} of {segs.length}
            </span>
            <b>
              {cur.label} {cur.title}
            </b>
          </span>
        )}
        <span className="nb-chev" aria-hidden="true">
          {drawer ? "▴" : "▾"}
        </span>
      </button>
      <button
        className="ghost job-close"
        aria-label="Close the Part"
        title="Close the Part (back to plain files)"
        onClick={() => {
          setPartDrawer(false);
          send({ type: "partOpen", partId: undefined });
        }}
      >
        <Icon.close />
      </button>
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
    const next = run ? nextHumanStep(run, process, requests, Math.floor(now / 30000) * 30000) : undefined;
    return (
      <>
        <div className="nb-now idle">{next ? <YouNext next={next} /> : <span className="dim small">{run ? "Nothing waiting for you" : "No run yet: open the Part to start one"}</span>}</div>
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
        </div>
        <div className="nb-acts">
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
      </div>
      <div className="nb-acts">
        {hasParts && <PartMenu label="Parts" className="ghost" />}
        {loaded.file && <RunFileButton file={loaded.file} label="Run ▶" className="job-run" />}
      </div>
    </>
  );
}

function ItemText({ it }: { it: AttentionItem }) {
  return (
    <div className="nb-now">
      <b className="prewrap nb-title">{it.title}</b>
      {it.detail && <span className="dim nb-detail prewrap">{it.detail}</span>}
      {it.stale && <span className="nb-why">{it.stale}</span>}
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
            <b>{i.title}</b> {i.detail && <span className="dim">{i.detail}</span>}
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
      {partId !== undefined ? <PartContext partId={partId} compact={false} /> : top && hasParts ? <PartMenu label="Parts" className="ghost" /> : null}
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
      {open && more.length > 0 && <MoreList items={more} />}
    </div>
  );
}

/** Phone: one line (the question and its main button); tap it for details, progress and the queue. */
function PhoneBar() {
  const s = useStore();
  const partId = useProjectStore((x) => x.openPartId);
  const items = attentionItems(s);
  const [open, setOpen] = useState(false);
  const ref = useBarHeight(items.length > 0);
  useEscape(open, () => setOpen(false));
  const top = items[0];
  if (!top) return null;
  const primary = top.actions.find((a) => a.kind === "primary") ?? top.actions[0];
  const more = items.slice(1);
  return (
    <div ref={ref} className={`nowbar phone lvl-${top.level}`} role="region" aria-label="Now bar" aria-live={top.level === "bad" ? "assertive" : "polite"}>
      <button className="nb-line" aria-expanded={open} title={open ? "Hide details" : "Show details"} onClick={() => setOpen(!open)}>
        <span className="ic" aria-hidden="true">
          {top.level === "info" ? "i" : "!"}
        </span>
        <b className="nb-title">{top.title}</b>
        {more.length > 0 && <span className="chip more">+{more.length}</span>}
        <span className="nb-chev" aria-hidden="true">
          {open ? "▴" : "▾"}
        </span>
      </button>
      {!open && primary && !top.read && <ActionButton a={primary} />}
      {!open && top.read && (
        <button className="small" onClick={() => setOpen(true)} title="Read it first: the buttons are inside">
          Read
        </button>
      )}
      {top.progress && !open && <i className="nb-pbar" style={{ width: `${top.progress.pct}%` }} aria-hidden="true" />}
      {open && (
        <div className="nb-sheet">
          <ItemText it={top} />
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
          {partId !== undefined && <PartContext partId={partId} compact={false} />}
          {more.length > 0 && (
            <>
              <span className="lbl">Also waiting</span>
              <MoreList items={more} />
            </>
          )}
        </div>
      )}
    </div>
  );
}

export function NowBar({ phone }: { phone: boolean }) {
  return phone ? <PhoneBar /> : <DesktopBar />;
}
