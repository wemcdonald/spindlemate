import { memo, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactElement } from "react";
import type { Plan, Vec3 } from "@spindlemate/protocol";
import { MOVE_KIND_INDEX } from "@spindlemate/gcode";
import { useStore } from "../../store.ts";
import { sameStep, selectStep, setHover, useUi, type LayerId, type StepRef } from "../../ui.ts";
import { playedSplit, stockBox, type BedScene, type ModelScene, type PlacedToolpath, type PlanMove } from "../../bed/scene.ts";
import { jawFacesViewer, primExtent, rotaryExtent, rotatePositions, type RotaryPrim, type RotaryScene } from "../../bed/rotary.ts";
import { aboutAxis, mul, silhouette, type MeshData } from "../../bed/model.ts";

export type FlatView = "top" | "front";

/** machine -> SVG user units. Top: X right, Y up. Front: X right, Z up. */
const proj = (view: FlatView) => (p: Vec3): [number, number] => (view === "top" ? [p.x, -p.y] : [p.x, -p.z]);

const f = (n: number) => (Math.round(n * 100) / 100).toString();

interface Frame {
  u0: number;
  u1: number;
  v0: number;
  v1: number;
}

function travelFrame(scene: BedScene, view: FlatView): Frame {
  const t = scene.travel;
  return view === "top"
    ? { u0: t.min.x, u1: t.max.x, v0: -t.max.y, v1: -t.min.y }
    : { u0: t.min.x, u1: t.max.x, v0: -t.max.z, v1: -t.min.z };
}

/** What the view shows: the travel envelope, grown to fit the rotary module when it's drawn. */
function frameOf(scene: BedScene, view: FlatView): Frame {
  const f = travelFrame(scene, view);
  if (!scene.rotary) return f;
  const e = rotaryExtent(scene.rotary, view === "top" ? "y" : "z");
  const m = 3;
  return { u0: Math.min(f.u0, e.x0 - m), u1: Math.max(f.u1, e.x1 + m), v0: Math.min(f.v0, -e.v1 - m), v1: Math.max(f.v1, -e.v0 + m) };
}

// ---------------------------------------------------------------------------
// toolpath -> path strings (merged polylines, sub-resolution points dropped)
// ---------------------------------------------------------------------------

type Group = "rapid" | "cut" | "probe";
const K = MOVE_KIND_INDEX;
const groupOf = (k: number): Group => (k === K.rapid || k === K.home || k === K.jog ? "rapid" : k === K.probe ? "probe" : "cut");

function toolpathPaths(tp: PlacedToolpath, view: FlatView, from: number, to: number): Record<Group, string> {
  const out: Record<Group, string[]> = { rapid: [], cut: [], probe: [] };
  const p = tp.positions;
  const top = view === "top";
  const MIN = 0.15; // mm; below this a point adds nothing visible at bed scale
  let lastG: Group | undefined;
  let lu = NaN, lv = NaN; // last emitted point
  let pu = NaN, pv = NaN; // pending (skipped) point
  let pending = false;
  const flush = () => {
    if (pending && lastG) out[lastG].push(`L${f(pu)} ${f(pv)}`);
    if (pending) {
      lu = pu;
      lv = pv;
    }
    pending = false;
  };
  for (let s = from; s < to; s++) {
    const b = s * 6;
    const g = groupOf(tp.kinds[s]!);
    const au = p[b]!, av = top ? -p[b + 1]! : -p[b + 2]!;
    const bu = p[b + 3]!, bv = top ? -p[b + 4]! : -p[b + 5]!;
    const contU = pending ? pu : lu, contV = pending ? pv : lv;
    if (g !== lastG || Math.abs(au - contU) > 1e-3 || Math.abs(av - contV) > 1e-3) {
      flush();
      out[g].push(`M${f(au)} ${f(av)}`);
      lu = au;
      lv = av;
      lastG = g;
    }
    if (Math.hypot(bu - lu, bv - lv) < MIN) {
      pu = bu;
      pv = bv;
      pending = true;
    } else {
      pending = false;
      out[g].push(`L${f(bu)} ${f(bv)}`);
      lu = bu;
      lv = bv;
    }
  }
  flush();
  return { rapid: out.rapid.join(""), cut: out.cut.join(""), probe: out.probe.join("") };
}

function outPaths(tp: PlacedToolpath, view: FlatView): string {
  const p = tp.positions;
  const parts: string[] = [];
  for (const s of tp.outIndex) {
    const b = s * 6;
    const [au, av] = view === "top" ? [p[b]!, -p[b + 1]!] : [p[b]!, -p[b + 2]!];
    const [bu, bv] = view === "top" ? [p[b + 3]!, -p[b + 4]!] : [p[b + 3]!, -p[b + 5]!];
    parts.push(`M${f(au)} ${f(av)}L${f(bu)} ${f(bv)}`);
  }
  return parts.join("");
}

const Toolpath = memo(function Toolpath({ tp, view, split, limits }: { tp: PlacedToolpath; view: FlatView; split: number; limits: boolean }) {
  const n = tp.kinds.length;
  const done = useMemo(() => (split > 0 ? toolpathPaths(tp, view, 0, split) : undefined), [tp, view, split]);
  const rest = useMemo(() => toolpathPaths(tp, view, split, n), [tp, view, split, n]);
  const out = useMemo(() => (limits && tp.outSegments > 0 ? outPaths(tp, view) : ""), [tp, view, limits]);
  const running = split > 0;
  return (
    <g className={`tp ${running ? "tp-running" : ""}`}>
      <path className="tp-rapid" d={rest.rapid} />
      <path className="tp-cut" d={rest.cut} />
      <path className="tp-probe" d={rest.probe} />
      {done && (
        <g className="tp-done">
          <path className="tp-cut" d={done.cut} />
          <path className="tp-probe" d={done.probe} />
        </g>
      )}
      {out && <path className="tp-out" d={out} />}
    </g>
  );
});

// ---------------------------------------------------------------------------
// plan moves
// ---------------------------------------------------------------------------

function movePath(m: PlanMove, pr: (p: Vec3) => [number, number]): string {
  return m.points.map((p, i) => {
    const [u, v] = pr(p);
    return `${i === 0 ? "M" : "L"}${f(u)} ${f(v)}`;
  }).join("");
}

function shortDesc(plans: Record<string, Plan>, ref: StepRef): string {
  const d = plans[ref.planId]?.steps[ref.step]?.description ?? "";
  return d.length > 26 ? `${d.slice(0, 25)}…` : d;
}

function PlanLayer({ moves, view, hover, labels }: { moves: PlanMove[]; view: FlatView; hover: StepRef | undefined; labels: boolean }) {
  const plans = useStore((s) => s.plans);
  const pr = proj(view);
  // one label per step, at the end of its last move
  const ends = useMemo(() => {
    const m = new Map<string, { ref: StepRef; at: Vec3; verdict: PlanMove["verdict"] }>();
    for (const mv of moves) m.set(`${mv.planId}:${mv.step}`, { ref: { planId: mv.planId, step: mv.step }, at: mv.points[mv.points.length - 1]!, verdict: mv.verdict });
    return [...m.values()];
  }, [moves]);
  const showAll = labels && ends.length <= 8;
  return (
    <g className="plan">
      {moves.map((m, i) => {
        const hl = sameStep(hover, m.planId, m.step);
        const ref = { planId: m.planId, step: m.step };
        const d = movePath(m, pr);
        return (
          <g key={i} className={`pm pm-${m.kind} v-${m.verdict} ${hl ? "hl" : ""} ${m.out ? "out" : ""} ${m.predicted ? "predicted" : ""}`}>
            <path className="pm-line" d={d} />
            <path
              className="pm-hit"
              d={d}
              onMouseEnter={() => setHover(ref)}
              onMouseLeave={() => setHover(undefined)}
              onClick={() => selectStep(ref)}
            >
              <title>{`Step ${m.step + 1}: ${shortDesc(plans, ref)}`}</title>
            </path>
          </g>
        );
      })}
      {moves.filter((m) => m.kind === "probe").map((m, i) => {
        const [u, v] = pr(m.points[m.points.length - 1]!);
        return <circle key={`pt${i}`} className={`pm-target ${sameStep(hover, m.planId, m.step) ? "hl" : ""}`} cx={u} cy={v} r={3} />;
      })}
      {ends.map((e) => {
        if (!showAll && !sameStep(hover, e.ref.planId, e.ref.step)) return null;
        const [u, v] = pr(e.at);
        return (
          <text key={`${e.ref.planId}:${e.ref.step}`} className={`pm-label v-${e.verdict}`} x={u + 4} y={v - 3}>
            {e.ref.step + 1} {shortDesc(plans, e.ref)}
          </text>
        );
      })}
    </g>
  );
}

// ---------------------------------------------------------------------------
// rotary module and part model
// ---------------------------------------------------------------------------

/** A primitive as an SVG polygon in the view (u = x, v = -y or -z). */
function primPoints(p: RotaryPrim, view: FlatView, ay: number, az: number): string {
  const ax = view === "top" ? "y" : "z";
  if (p.kind === "cyl") {
    const c = view === "top" ? ay : az;
    const pts: [number, number][] = [[p.x0, c - p.r0], [p.x1, c - p.r1], [p.x1, c + p.r1], [p.x0, c + p.r0]];
    return pts.map(([u, v]) => `${f(u)},${f(-v)}`).join(" ");
  }
  const e = primExtent(p, ax, ay, az);
  return [[e.x0, e.v0], [e.x1, e.v0], [e.x1, e.v1], [e.x0, e.v1]].map(([u, v]) => `${f(u!)},${f(-v!)}`).join(" ");
}

const RotaryLayer = memo(function RotaryLayer({ r, view }: { r: RotaryScene; view: FlatView }) {
  const { axisY: ay, axisZ: az } = r.resolved;
  const ax = view === "top" ? "y" : "z";
  const body = r.prims.filter((p) => p.kind !== "jaw");
  const jaws = r.prims.filter((p): p is Extract<RotaryPrim, { kind: "jaw" }> => p.kind === "jaw");
  const far = jaws.filter((j) => !jawFacesViewer(j, ax));
  const near = jaws.filter((j) => jawFacesViewer(j, ax));
  const v = -(view === "top" ? ay : az);
  const head = r.prims.find((p) => p.role === "head");
  const label = head && head.kind === "box" ? { u: head.min.x + 2, v: -(view === "top" ? head.max.y : head.max.z) - 1.5 } : undefined;
  return (
    <g className="rotary" aria-label="Rotary module (schematic)">
      {body.map((p, i) => (
        <polygon key={i} className={`rot-${p.role}`} points={primPoints(p, view, ay, az)} />
      ))}
      {far.map((p, i) => (
        <polygon key={`f${i}`} className="rot-jaw far" points={primPoints(p, view, ay, az)} />
      ))}
      {near.map((p, i) => (
        <polygon key={`n${i}`} className="rot-jaw" points={primPoints(p, view, ay, az)} />
      ))}
      <line className="rot-axis" x1={f(r.axis.x0 - 10)} y1={f(v)} x2={f(r.axis.x1 + 10)} y2={f(v)} />
      {label && (
        <text className="rot-label" x={f(label.u)} y={f(label.v)}>
          4th axis
        </text>
      )}
    </g>
  );
});

function ModelOutline({ model, mesh, view }: { model: ModelScene; mesh: MeshData; view: FlatView }) {
  // half-degree steps: a turning part redraws its outline a few hundred times a revolution, not every report
  const spin = model.spin;
  const deg = spin ? Math.round(spin.deg * 2) / 2 : 0;
  const pts = useMemo(() => {
    const m = spin ? mul(aboutAxis(spin.axisY, spin.axisZ, deg), model.matrix) : model.matrix;
    return silhouette(mesh, m, view)
      .map(([u, v]) => `${f(u)},${f(-v)}`)
      .join(" ");
  }, [mesh, model.matrix, spin?.axisY, spin?.axisZ, deg, view]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <g className="model-sil">
      <polygon points={pts} />
      <title>{`${model.file} (${model.why})`}</title>
    </g>
  );
}

// ---------------------------------------------------------------------------
// view
// ---------------------------------------------------------------------------

function Grid({ fr }: { fr: Frame }) {
  const lines: ReactElement[] = [];
  for (let u = Math.ceil(fr.u0 / 10) * 10; u <= fr.u1; u += 10) {
    lines.push(<line key={`u${u}`} className={u % 50 === 0 ? "g2" : "g1"} x1={u} y1={fr.v0} x2={u} y2={fr.v1} />);
  }
  for (let v = Math.ceil(fr.v0 / 10) * 10; v <= fr.v1; v += 10) {
    lines.push(<line key={`v${v}`} className={v % 50 === 0 ? "g2" : "g1"} x1={fr.u0} y1={v} x2={fr.u1} y2={v} />);
  }
  return <g className="grid">{lines}</g>;
}

export function Bed2D({ scene, view, layers, playedLine, mesh }: { scene: BedScene; view: FlatView; layers: Record<LayerId, boolean>; playedLine: number | undefined; mesh: MeshData | undefined }) {
  const hover = useUi((s) => s.hover);
  const fr = frameOf(scene, view);
  const tf = travelFrame(scene, view);
  const pr = proj(view);
  const w = fr.u1 - fr.u0;
  const h = fr.v1 - fr.v0;
  const vbW = w + 21;
  const vbH = h + 15;
  const vb = `${f(fr.u0 - 16)} ${f(fr.v0 - 5)} ${f(vbW)} ${f(vbH)}`;
  // keep labels ~11 px on screen whatever the zoom: font size in user units = px / (px per unit)
  const svgRef = useRef<SVGSVGElement>(null);
  const [ppu, setPpu] = useState(3);
  useEffect(() => {
    const el = svgRef.current;
    if (!el) return;
    const measure = () => {
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) setPpu(Math.min(r.width / vbW, r.height / vbH));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [vbW, vbH]);
  const fontStyle = { "--fs": `${(11 / ppu).toFixed(3)}px` } as CSSProperties;
  // a rotary toolpath is stored in the part's frame: turn it with the part (1° steps)
  const placed = scene.toolpath;
  const wrapDeg = placed?.wrap ? Math.round(scene.rotary?.workA ?? 0) : 0;
  const tp = useMemo(
    () => (placed?.wrap && wrapDeg !== 0 ? { ...placed, positions: rotatePositions(placed.positions, placed.wrap.axisY, placed.wrap.axisZ, wrapDeg) } : placed),
    [placed, wrapDeg],
  );
  // quantize the played split so a running job re-renders the path ~200 times, not every report
  const split = useMemo(() => {
    if (!tp || playedLine === undefined) return 0;
    const n = tp.kinds.length;
    const q = Math.max(1, Math.floor(n / 200));
    return Math.min(n, Math.floor(playedSplit(tp.lines, playedLine) / q) * q);
  }, [tp, playedLine]);
  const anyOut = scene.violations.plan + scene.violations.toolpath > 0;
  const axisV = view === "top" ? "Y" : "Z";
  const t = scene.travel;
  const vLo = view === "top" ? t.min.y : t.min.z;
  const vHi = view === "top" ? t.max.y : t.max.z;

  return (
    <svg ref={svgRef} style={fontStyle} className={`bed-svg view-${view}`} viewBox={vb} preserveAspectRatio="xMidYMid meet" role="img" aria-label={`Bed, ${view} view`}>
      <rect className="env-fill" x={fr.u0} y={fr.v0} width={w} height={h} rx={2} />
      <Grid fr={fr} />
      <rect className={`env ${layers.limits && anyOut ? "env-bad" : ""}`} x={tf.u0} y={tf.v0} width={tf.u1 - tf.u0} height={tf.v1 - tf.v0} rx={2} />

      {view === "front" && (
        <g className="clear-line">
          <line x1={tf.u0} y1={-scene.clearanceZ} x2={tf.u1} y2={-scene.clearanceZ} />
          <text x={tf.u1 - 1} y={-scene.clearanceZ + 4.5} textAnchor="end">clearance</text>
        </g>
      )}

      {scene.rotary && <RotaryLayer r={scene.rotary} view={view} />}

      {layers.stock && scene.stock && (() => {
        const b = stockBox(scene.stock.model);
        const [u0, v0] = pr(b.min);
        const [u1, v1] = pr(b.max);
        const cyl = scene.stock.model.kind === "cylinder";
        return (
          <g className={`stock ${scene.stock.inferred ? "inferred" : ""}`}>
            <rect x={Math.min(u0, u1)} y={Math.min(v0, v1)} width={Math.abs(u1 - u0)} height={Math.abs(v1 - v0)} rx={cyl ? Math.min(Math.abs(v1 - v0), Math.abs(u1 - u0)) / 2 : 0.5} />
            <text x={Math.min(u0, u1) + 1.5} y={Math.min(v0, v1) - 1.5}>{scene.stock.inferred ? "stock (from probe hits)" : "stock"}</text>
          </g>
        );
      })()}

      {layers.model && scene.model && mesh && <ModelOutline model={scene.model} mesh={mesh} view={view} />}

      {layers.toolpath && tp && <Toolpath tp={tp} view={view} split={split} limits={layers.limits} />}

      {layers.origins &&
        scene.origins.map((o) => {
          const [u, v] = pr(o.pos);
          return (
            <g key={o.name} className={`origin ${o.active ? "active" : ""} ${o.derived ? "derived" : ""}`} transform={`translate(${f(u)} ${f(v)})`}>
              <path d="M0 0H9M0 0V-9" />
              <circle r={o.active ? 1.5 : 1.1} />
              <text x={2.5} y={4.5}>{o.name}</text>
            </g>
          );
        })}

      {layers.probe &&
        scene.probes.map((p, i) => {
          const [u, v] = pr(p.pos);
          return (
            <g key={i} className={`hit hit-${p.source}`}>
              <circle cx={u} cy={v} r={1.3} />
              {p.label && <text x={u + 2.5} y={v + 1.5}>{p.label}</text>}
            </g>
          );
        })}

      {layers.plan && scene.planMoves.length > 0 && <PlanLayer moves={scene.planMoves} view={view} hover={hover} labels />}

      {scene.tool && (() => {
        const [u, v] = pr(scene.tool.pos);
        const label = scene.tool.number !== undefined ? `T${scene.tool.number}` : "tool";
        return view === "top" ? (
          <g className="toolmark" transform={`translate(${f(u)} ${f(v)})`}>
            <circle className="halo" r={5} />
            <path d="M-7 0H7M0 -7V7" />
            <circle className="tip" r={1.6} />
            <text x={4.5} y={-4.5}>{label}</text>
          </g>
        ) : (
          <g className="toolmark" transform={`translate(${f(u)} ${f(v)})`}>
            <rect className="body" x={-3} y={-24} width={6} height={24} rx={1} />
            <circle className="tip" r={1.4} />
            <text x={5} y={-18}>{label}</text>
          </g>
        );
      })()}

      <g className="axis-lbl">
        <text x={tf.u0} y={fr.v1 + 7}>X {f(t.min.x)}</text>
        <text x={tf.u1} y={fr.v1 + 7} textAnchor="end">{f(t.max.x)}</text>
        <text x={fr.u0 - 2} y={tf.v0 + 4} textAnchor="end">{axisV} {f(vHi)}</text>
        <text x={fr.u0 - 2} y={tf.v1} textAnchor="end">{f(vLo)}</text>
      </g>
    </svg>
  );
}
