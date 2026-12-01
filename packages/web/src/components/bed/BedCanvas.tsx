import { Component, lazy, Suspense, type ReactNode } from "react";
import { isJobActive } from "../../gate.ts";
import { useLive } from "../../live.ts";
import { useStore } from "../../store.ts";
import { useUi } from "../../ui.ts";
import { useBedScene } from "../../bed/useBedScene.ts";
import type { BedScene, ZMark } from "../../bed/scene.ts";
import { Bed2D } from "./Bed2D.tsx";
import { BED_MAX_TRIANGLES, useModelMesh, type ModelLoad } from "../../model/load.ts";

const Bed3D = lazy(() => import("./Bed3D.tsx"));

/** Keeps a failed 3D chunk (e.g. stale after a server rebuild) from blanking the app. */
class Bed3DBoundary extends Component<{ children: ReactNode }, { error: string | undefined }> {
  override state = { error: undefined as string | undefined };
  static getDerivedStateFromError(e: unknown) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
  override render() {
    if (this.state.error) {
      return (
        <div className="bed-msg">
          <div className="bad">3D view failed to load ({this.state.error}).</div>
          <div className="btnrow" style={{ justifyContent: "center", marginTop: 8 }}>
            <button onClick={() => location.reload()}>Reload page</button>
            <button onClick={() => useUi.setState({ bedView: "top" })}>Back to Top</button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

const fz = (z: number) => (Math.abs(z) >= 100 ? z.toFixed(0) : z.toFixed(1));

function ZGauge({ scene }: { scene: BedScene }) {
  const t = scene.travel;
  const span = t.max.z - t.min.z || 1;
  const pct = (z: number) => Math.min(100, Math.max(0, ((t.max.z - z) / span) * 100));
  // nudge marks that land on top of each other
  const placed: (ZMark & { top: number })[] = [];
  for (const m of [...scene.zMarks].sort((a, b) => b.z - a.z)) {
    let top = pct(m.z);
    const prev = placed[placed.length - 1];
    if (prev && top - prev.top < 4.5) top = Math.min(100, prev.top + 4.5);
    placed.push({ ...m, top });
  }
  return (
    <div className="zg" aria-label="Z gauge">
      <div className="track" />
      {scene.tool && <div className="fill" style={{ top: `${pct(scene.tool.pos.z)}%` }} />}
      {placed.map((m, i) => (
        <div key={i} className={`mk z-${m.tone}`} style={{ top: `${m.top}%` }} title={`Z ${m.z.toFixed(3)} (machine)`}>
          <i />
          {fz(m.z)} <span className="mk-l">{m.label}</span>
        </div>
      ))}
    </div>
  );
}

function Footer({ scene, msg, model }: { scene: BedScene; msg: { text: string; bad: boolean } | undefined; model: ModelLoad | undefined }) {
  const t = scene.travel;
  const size = `${(t.max.x - t.min.x).toFixed(0)} × ${(t.max.y - t.min.y).toFixed(0)} × ${(t.max.z - t.min.z).toFixed(0)}`;
  const { plan, toolpath } = scene.violations;
  return (
    <div className="bedfoot">
      <span>travel {size}</span>
      {plan > 0 && <span className="bad">{plan} plan move{plan === 1 ? "" : "s"} outside travel</span>}
      {toolpath > 0 && <span className="bad">{toolpath.toLocaleString()} toolpath segment{toolpath === 1 ? "" : "s"} outside travel</span>}
      {scene.toolpath?.unplaced && <span className="warn-t">toolpath shown at work 0 (origin unknown)</span>}
      {scene.rotary && (
        <span className="bed-rotary-note" title={`Axis Y from ${scene.rotary.resolved.from.axisY}, Z from ${scene.rotary.resolved.from.axisZ}, head X from ${scene.rotary.resolved.from.headX}. Module drawing is schematic, sizes approximate (Settings → Machine).`}>
          4th axis: {scene.rotary.resolved.reason} · A {scene.rotary.machineA.toFixed(1)}°
        </span>
      )}
      {scene.model && model?.state === "loading" && <span className="bed-hint">loading model…</span>}
      {scene.model && model?.state === "error" && <span className="bad">model: {model.message}</span>}
      {scene.model && model?.state === "ready" && model.mesh && model.mesh.index.length / 3 < model.mesh.sourceTriangles && (
        <span className="bed-hint" title={`${scene.model.file}: ${model.mesh.sourceTriangles.toLocaleString()} triangles in the file`}>
          model simplified to {(model.mesh.index.length / 3).toLocaleString()} triangles
        </span>
      )}
      {msg && <span className={msg.bad ? "bad" : ""}>{msg.text}</span>}
      {!msg && scene.planMoves.length > 0 && <span className="bed-hint">hover a plan step to highlight its move</span>}
    </div>
  );
}

/** The bed: Top / Front SVG or 3D, Z gauge, footer, stale overlay. Fills its parent. */
export function BedCanvas() {
  const { scene, toolpath } = useBedScene();
  const md = scene.model;
  const model = useModelMesh(md?.partId, md?.file, md?.version, BED_MAX_TRIANGLES);
  const mesh = model?.state === "ready" ? model.mesh : undefined;
  const view = useUi((s) => s.bedView);
  const layers = useUi((s) => s.layers);
  const live = useLive();
  const previewId = useStore((s) => s.previewId);
  const job = useStore((s) => s.job);
  const lines = useStore((s) => s.status?.progress?.lines);
  const playedLine = isJobActive(job.phase) && job.libraryId !== undefined && job.libraryId === previewId ? lines : undefined;
  const stale = live.level !== "live";

  const msg =
    toolpath?.state === "loading"
      ? { text: "Interpreting toolpath…", bad: false }
      : toolpath?.state === "error"
        ? { text: `Toolpath failed: ${toolpath.message ?? "unknown error"}`, bad: true }
        : toolpath?.message !== undefined
          ? { text: toolpath.message, bad: false }
          : undefined;

  return (
    <div className={`bedwrap ${stale ? "stale" : ""} bed-${view}`}>
      {view === "3d" ? (
        <Bed3DBoundary>
          <Suspense fallback={<div className="bed-msg dim">Loading 3D…</div>}>
            <Bed3D scene={scene} layers={layers} playedLine={playedLine} mesh={mesh} />
          </Suspense>
        </Bed3DBoundary>
      ) : (
        <>
          <Bed2D scene={scene} view={view} layers={layers} playedLine={playedLine} mesh={mesh} />
          <ZGauge scene={scene} />
        </>
      )}
      <Footer scene={scene} msg={msg} model={model} />
      {stale && (
        <div className="bed-stale" role="status">
          {live.label} · {live.seen ?? "no data"}
        </div>
      )}
    </div>
  );
}
