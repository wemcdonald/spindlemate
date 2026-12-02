import { useEffect, useState } from "react";
import { useCommandBlock, useLive, useMotionBlock } from "../../live.ts";
import { feedHold } from "../../machine.ts";
import { useStore } from "../../store.ts";
import { openTab } from "../../ui.ts";
import { hms } from "../../util.ts";
import { send } from "../../ws.ts";
import { Icon } from "../shell/icons.tsx";
import { Dro } from "./Dro.tsx";
import { Jog } from "./Jog.tsx";

function kfmt(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(n % 1000 === 0 ? 0 : 1)}k` : n.toFixed(0);
}

function ProbeBadge() {
  const probe = useStore((s) => s.probeState);
  if (!probe) return null;
  const alive = probe.alive === undefined ? "signal unchecked" : probe.alive ? "alive" : "no signal";
  const ok = probe.registered && probe.alive === true;
  return (
    <span className={`v ${ok ? "ok" : probe.registered ? "ask" : ""}`} title={probe.message ?? `Probe ${probe.registered ? "registered" : "not registered"}, ${alive}`}>
      {probe.registered ? `${probe.which === "wired" ? "wired" : "3D"} probe · ${alive}` : "no probe"}
    </span>
  );
}

function Meters() {
  const st = useStore((s) => s.status);
  const toolState = useStore((s) => s.toolState);
  const tool = toolState?.tool ?? st?.tool?.number;
  const tlo = toolState?.tlo ?? st?.tool?.tlo;
  return (
    <div className="meters">
      <div className="meter">
        <div className="lbl" title="Feed rate: current / target (mm/min), with override % if not 100">Feed</div>
        <div className="v">
          {st?.feed ? st.feed.current.toFixed(0) : "---"}
          <small>/{st?.feed ? st.feed.target.toFixed(0) : "-"}</small>
          {st?.feed && st.feed.overridePct !== 100 && <small className="ovr"> {st.feed.overridePct}%</small>}
        </div>
      </div>
      <div className="meter">
        <div className="lbl" title="Spindle speed: current / target (RPM; k = thousands), with override %">Spindle</div>
        <div className="v">
          {st?.spindle ? kfmt(st.spindle.current) : "---"}
          <small>/{st?.spindle ? kfmt(st.spindle.target) : "-"}</small>
          {st?.spindle && st.spindle.overridePct !== 100 && <small className="ovr"> {st.spindle.overridePct}%</small>}
        </div>
      </div>
      <div className="meter">
        <div className="lbl" title="Active tool number (T) and its tool length offset (TLO, mm)">Tool</div>
        <div className="v" title={toolState ? `REFMZ ${toolState.refMz ?? "?"} · TOOLMZ ${toolState.toolMz ?? "?"}` : "Active tool number and tool length offset (TLO, mm)"}>
          {tool === undefined ? "---" : tool === 9999 ? "T9999" : `T${tool}`}
          <small> {tlo !== undefined ? tlo.toFixed(3) : ""}</small>
        </div>
      </div>
      <div className="meter-badges">
        <ProbeBadge />
      </div>
    </div>
  );
}

function Override({ label, kind, current, off }: { label: string; kind: "feed" | "spindle"; current: number | undefined; off: string | undefined }) {
  const [draft, setDraft] = useState<number | undefined>();
  useEffect(() => setDraft(undefined), [current]);
  useEffect(() => {
    if (draft === undefined) return;
    const t = setTimeout(() => setDraft(undefined), 3000);
    return () => clearTimeout(t);
  }, [draft]);
  const value = draft ?? current ?? 100;
  const commit = (v: number) => send({ type: "override", kind, percent: v });
  return (
    <label className="ovr-row">
      <span className="lbl">{label}</span>
      <input
        type="range"
        min={10}
        max={200}
        step={5}
        value={value}
        disabled={off !== undefined}
        title={off ?? `${label} override: scale ${kind === "feed" ? "feed rate" : "spindle speed"} from 10% to 200%`}
        aria-label={`${label} override`}
        onChange={(e) => setDraft(Number(e.target.value))}
        onPointerUp={(e) => commit(Number((e.target as HTMLInputElement).value))}
        onKeyUp={(e) => commit(Number((e.target as HTMLInputElement).value))}
      />
      <b className="mono">{value}%</b>
      <button className="small" disabled={off !== undefined} title={off ?? `Reset ${label.toLowerCase()} override to 100%`} onClick={() => { setDraft(100); commit(100); }}>100</button>
    </label>
  );
}

function JobCard() {
  const job = useStore((s) => s.job);
  const st = useStore((s) => s.status);
  const off = useCommandBlock();
  const [asking, setAsking] = useState(false);
  if (job.phase === "idle") return null;
  const live = job.phase === "running" || job.phase === "paused" || job.phase === "toolchange";
  const p = st?.progress;
  const pct = p ? Math.min(100, Math.max(0, p.percent)) : 0;
  const remaining = p && p.percent > 0 ? (p.elapsedSec * (100 - p.percent)) / p.percent : undefined;
  const up = job.upload && job.upload.total > 0 ? (job.upload.sent / job.upload.total) * 100 : undefined;
  const tone = job.phase === "toolchange" || job.phase === "paused" ? "warn" : job.phase === "failed" || job.phase === "aborted" ? "bad" : job.phase === "done" ? "ok" : "run";
  const name = job.path?.split("/").pop() ?? "Job";
  return (
    <section className="sec">
      <div className={`job tone-${tone}`}>
        <div className="job-h">
          <h4 title={job.path}>{name}</h4>
          <span className={`v ${tone === "warn" ? "ask" : tone}`} title="Job phase">{job.phase}</span>
        </div>
        {up !== undefined && job.phase === "uploading" && (
          <>
            <div className="bar"><div style={{ width: `${up}%` }} /></div>
            <p>Uploading {up.toFixed(0)}%</p>
          </>
        )}
        {live && p && (
          <>
            <div className="bar"><div style={{ width: `${pct}%` }} /></div>
            <p className="mono" title="Progress · current G-code line (L) · elapsed · estimated time left">
              {pct.toFixed(0)}% · L{p.lines.toLocaleString()} · {hms(p.elapsedSec)}
              {remaining !== undefined && ` · ~${hms(remaining)} left`}
            </p>
          </>
        )}
        {job.message && <p>{job.message}</p>}
        {live && (
          <>
            <div className="acts">
              <button disabled={off !== undefined || job.phase !== "running"} title={off ?? "Pause the running job"} onClick={() => send({ type: "jobPause" })}>Pause</button>
              <button disabled={off !== undefined || job.phase === "running"} title={off ?? (job.phase === "toolchange" ? "Tool change done: continue the job" : "Resume the paused job")} onClick={() => send({ type: "jobResume" })}>
                {job.phase === "toolchange" ? "Continue" : "Resume"}
              </button>
              {asking ? (
                <span className="confirm">
                  <button className="danger solid" title="Abort the job now" onClick={() => { setAsking(false); send({ type: "jobAbort" }); }}>Abort</button>
                  <button title="Keep the job going" onClick={() => setAsking(false)}>No</button>
                </span>
              ) : (
                <button disabled={off !== undefined} title={off ?? "Abort the job (asks to confirm)"} onClick={() => setAsking(true)}>Abort…</button>
              )}
            </div>
            <div className="ovrs">
              <Override label="Feed" kind="feed" current={st?.feed?.overridePct} off={off} />
              <Override label="Spindle" kind="spindle" current={st?.spindle?.overridePct} off={off} />
            </div>
          </>
        )}
      </div>
    </section>
  );
}

function QuickActions() {
  const motion = useMotionBlock();
  const cmd = useCommandBlock();
  const lightOn = useStore((s) => (s.diagnose?.fields["G"]?.[0] ?? 0) === 1);
  const [lightLocal, setLightLocal] = useState<boolean | undefined>(undefined);
  const light = lightLocal ?? lightOn;
  useEffect(() => setLightLocal(undefined), [lightOn]);
  return (
    <section className="sec">
      <div className="quick">
        <button disabled={motion !== undefined} title={motion ?? "Home all axes ($H)"} onClick={() => send({ type: "home" })}>
          <Icon.home />
          Home
        </button>
        <button disabled={motion !== undefined} title={motion ?? "Open the Probe tab to build a Z probe plan"} onClick={() => openTab("probe")}>
          <Icon.probe />
          Probe Z
        </button>
        <button disabled={cmd !== undefined} title={cmd ?? "Feed hold (Esc): pause motion"} onClick={feedHold}>
          <Icon.hold />
          Hold
        </button>
        <button
          className={light ? "lit" : ""}
          aria-pressed={light}
          disabled={cmd !== undefined}
          title={cmd ?? `Turn the machine light ${light ? "off (M822)" : "on (M821)"}`}
          onClick={() => {
            send({ type: "command", line: light ? "M822" : "M821" });
            setLightLocal(!light);
          }}
        >
          <Icon.light />
          Light
        </button>
        <button disabled={cmd !== undefined} title={cmd ?? "Clear an alarm lock ($X); does not home"} onClick={() => send({ type: "unlock" })}>
          <Icon.unlock />
          Unlock
        </button>
      </div>
    </section>
  );
}

export function InstrumentBody() {
  const live = useLive();
  return (
    <div className={`instrument ${live.level !== "live" ? "is-stale" : ""}`}>
      <section className="sec">
        <Dro />
        <Meters />
      </section>
      <JobCard />
      <QuickActions />
      <section className="sec">
        <div className="sec-h">
          <span className="lbl">Jog</span>
        </div>
        <Jog />
      </section>
    </div>
  );
}
