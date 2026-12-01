/**
 * 3D bed view (lazy chunk): the same scene model as the SVG views, drawn with three.js.
 * Renders on demand (orbit, resize, content change), not in a loop.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { MOVE_KIND_INDEX } from "@mc/gcode";
import { cssVar, useResolvedTheme } from "../../theme.ts";
import { sameStep, useUi, type LayerId } from "../../ui.ts";
import { playedSplit, stockBox, type BedScene } from "../../bed/scene.ts";

interface Colors {
  line2: THREE.Color;
  grid: THREE.Color;
  grid2: THREE.Color;
  path: THREE.Color;
  feed: THREE.Color;
  stock: THREE.Color;
  tool: THREE.Color;
  ok: THREE.Color;
  warn: THREE.Color;
  bad: THREE.Color;
  accent: THREE.Color;
  faint: THREE.Color;
  dark: boolean;
}

function readColors(dark: boolean): Colors {
  const c = (name: string, fallback: string) => {
    const v = cssVar(name);
    try {
      return new THREE.Color(/^#[0-9a-f]{6}$/i.test(v) ? v : fallback);
    } catch {
      return new THREE.Color(fallback);
    }
  };
  return {
    line2: c("--line2", "#333944"),
    grid: c("--grid", "#1b2027"),
    grid2: c("--grid2", "#262c35"),
    path: c("--path", "#38bdf8"),
    feed: c("--feedpath", "#3ecf8e"),
    stock: c("--stock", "#9aa3ae"),
    tool: c("--tool", "#ece9e2"),
    ok: c("--ok", "#3ecf8e"),
    warn: c("--warn", "#f5a524"),
    bad: c("--bad", "#ff4d4f"),
    accent: c("--accent", "#ff7a1a"),
    faint: c("--faint", "#5c626c"),
    dark,
  };
}

function disposeGroup(g: THREE.Object3D): void {
  g.traverse((o) => {
    const m = o as THREE.Mesh;
    m.geometry?.dispose();
    const mat = m.material as THREE.Material | THREE.Material[] | undefined;
    if (Array.isArray(mat)) mat.forEach((x) => x.dispose());
    else mat?.dispose();
  });
  g.clear();
}

interface Ctx {
  renderer: THREE.WebGLRenderer;
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  controls: OrbitControls;
  env: THREE.Group;
  toolpath: THREE.Group;
  plan: THREE.Group;
  marks: THREE.Group;
  tool: THREE.Group;
  render: () => void;
}

const K = MOVE_KIND_INDEX;
const v3 = (p: { x: number; y: number; z: number }) => new THREE.Vector3(p.x, p.y, p.z);

export default function Bed3D({ scene, layers, playedLine }: { scene: BedScene; layers: Record<LayerId, boolean>; playedLine: number | undefined }) {
  const host = useRef<HTMLDivElement>(null);
  const ctx = useRef<Ctx | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const theme = useResolvedTheme();
  const hover = useUi((s) => s.hover);
  // The App applies <html data-theme> in an effect, which runs after ours: watch the attribute so
  // materials are re-read once the new tokens are actually in place.
  const [applied, setApplied] = useState(() => document.documentElement.dataset["theme"] ?? "dark");
  useEffect(() => {
    const root = document.documentElement;
    const mo = new MutationObserver(() => setApplied(root.dataset["theme"] ?? "dark"));
    mo.observe(root, { attributes: true, attributeFilter: ["data-theme"] });
    return () => mo.disconnect();
  }, []);
  const colors = useMemo(() => readColors(applied !== "light"), [applied, theme]); // eslint-disable-line react-hooks/exhaustive-deps
  const t = scene.travel;

  // --- lifecycle ---
  useEffect(() => {
    const el = host.current;
    if (!el) return;
    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    } catch {
      setError("WebGL is not available in this browser, so the 3D view can't be shown. Top and Front still work.");
      return;
    }
    renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
    renderer.setClearColor(0x000000, 0);
    el.appendChild(renderer.domElement);
    const s3 = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(40, 1, 1, 4000);
    camera.up.set(0, 0, 1);
    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = false;
    s3.add(new THREE.AmbientLight(0xffffff, 0.8));
    const sun = new THREE.DirectionalLight(0xffffff, 1.4);
    sun.position.set(100, -200, 300);
    s3.add(sun);
    const env = new THREE.Group(), toolpath = new THREE.Group(), plan = new THREE.Group(), marks = new THREE.Group(), tool = new THREE.Group();
    s3.add(env, toolpath, plan, marks, tool);
    let raf = 0;
    const render = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => renderer.render(s3, camera));
    };
    controls.addEventListener("change", render);
    ctx.current = { renderer, scene: s3, camera, controls, env, toolpath, plan, marks, tool, render };
    const ro = new ResizeObserver(() => {
      const w = el.clientWidth, h = el.clientHeight;
      if (w === 0 || h === 0) return;
      renderer.setSize(w, h);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      render();
    });
    ro.observe(el);
    return () => {
      ro.disconnect();
      cancelAnimationFrame(raf);
      controls.dispose();
      for (const g of [env, toolpath, plan, marks, tool]) disposeGroup(g);
      renderer.dispose();
      renderer.domElement.remove();
      ctx.current = undefined;
    };
  }, []);

  // --- camera: fit the envelope once it's known ---
  const tKey = `${t.min.x},${t.min.y},${t.min.z},${t.max.x},${t.max.y},${t.max.z}`;
  useEffect(() => {
    const c = ctx.current;
    if (!c) return;
    const center = new THREE.Vector3((t.min.x + t.max.x) / 2, (t.min.y + t.max.y) / 2, (t.min.z + t.max.z) / 2);
    const size = Math.max(t.max.x - t.min.x, t.max.y - t.min.y, t.max.z - t.min.z);
    // distance that fits the envelope's bounding sphere in the vertical field of view, with margin
    const r = Math.hypot(t.max.x - t.min.x, t.max.y - t.min.y, t.max.z - t.min.z) / 2;
    const dist = (r / Math.sin((c.camera.fov * Math.PI) / 360)) * 1.08;
    c.camera.position.copy(center).add(new THREE.Vector3(0.95, -1.35, 1.15).normalize().multiplyScalar(dist));
    c.camera.near = size / 100;
    c.camera.far = size * 20;
    c.camera.updateProjectionMatrix();
    c.controls.target.copy(center);
    c.controls.update();
    c.render();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tKey]);

  // --- envelope + grid ---
  const anyOut = scene.violations.plan + scene.violations.toolpath > 0;
  useEffect(() => {
    const c = ctx.current;
    if (!c) return;
    disposeGroup(c.env);
    const w = t.max.x - t.min.x, d = t.max.y - t.min.y, h = t.max.z - t.min.z;
    const box = new THREE.LineSegments(
      new THREE.EdgesGeometry(new THREE.BoxGeometry(w, d, h)),
      new THREE.LineBasicMaterial({ color: layers.limits && anyOut ? colors.bad : colors.line2 }),
    );
    box.position.set(t.min.x + w / 2, t.min.y + d / 2, t.min.z + h / 2);
    c.env.add(box);
    const span = Math.max(w, d);
    const grid = new THREE.GridHelper(span, Math.round(span / 10), colors.grid2, colors.grid);
    grid.rotation.x = Math.PI / 2;
    grid.position.set(t.min.x + w / 2, t.min.y + d / 2, t.min.z);
    c.env.add(grid);
    // clearance plane outline
    const cl = new THREE.LineSegments(
      new THREE.EdgesGeometry(new THREE.PlaneGeometry(w, d)),
      new THREE.LineDashedMaterial({ color: colors.path, dashSize: 4, gapSize: 3, transparent: true, opacity: 0.5 }),
    );
    cl.computeLineDistances();
    cl.position.set(t.min.x + w / 2, t.min.y + d / 2, scene.clearanceZ);
    c.env.add(cl);
    c.render();
  }, [colors, tKey, layers.limits, anyOut, scene.clearanceZ]); // eslint-disable-line react-hooks/exhaustive-deps

  // --- toolpath ---
  const tp = scene.toolpath;
  const split = useMemo(() => {
    if (!tp || playedLine === undefined) return 0;
    const n = tp.kinds.length;
    const q = Math.max(1, Math.floor(n / 200));
    return Math.min(n, Math.floor(playedSplit(tp.lines, playedLine) / q) * q);
  }, [tp, playedLine]);
  useEffect(() => {
    const c = ctx.current;
    if (!c) return;
    disposeGroup(c.toolpath);
    if (tp && layers.toolpath) {
      const p = tp.positions;
      const cutDone: number[] = [], cutRest: number[] = [], rap: number[] = [], probe: number[] = [];
      for (let s = 0; s < tp.kinds.length; s++) {
        const k = tp.kinds[s]!;
        const dst = k === K.rapid || k === K.home || k === K.jog ? rap : k === K.probe ? probe : s < split ? cutDone : cutRest;
        for (let j = 0; j < 6; j++) dst.push(p[s * 6 + j]!);
      }
      const seg = (arr: number[], mat: THREE.LineBasicMaterial | THREE.LineDashedMaterial) => {
        if (arr.length === 0) return;
        const g = new THREE.BufferGeometry();
        g.setAttribute("position", new THREE.Float32BufferAttribute(arr, 3));
        const l = new THREE.LineSegments(g, mat);
        if (mat instanceof THREE.LineDashedMaterial) l.computeLineDistances();
        c.toolpath.add(l);
      };
      const running = split > 0;
      seg(cutDone, new THREE.LineBasicMaterial({ color: colors.feed }));
      seg(cutRest, new THREE.LineBasicMaterial({ color: colors.feed, transparent: running, opacity: running ? 0.3 : 1 }));
      seg(probe, new THREE.LineBasicMaterial({ color: colors.warn }));
      seg(rap, new THREE.LineDashedMaterial({ color: colors.faint, dashSize: 2, gapSize: 2, transparent: true, opacity: 0.7 }));
      if (layers.limits && tp.outIndex.length > 0) {
        const out: number[] = [];
        for (const s of tp.outIndex) for (let j = 0; j < 6; j++) out.push(p[s * 6 + j]!);
        seg(out, new THREE.LineBasicMaterial({ color: colors.bad }));
      }
    }
    c.render();
  }, [tp, split, colors, layers.toolpath, layers.limits]);

  // --- plan moves ---
  useEffect(() => {
    const c = ctx.current;
    if (!c) return;
    disposeGroup(c.plan);
    if (layers.plan) {
      for (const m of scene.planMoves) {
        const hl = sameStep(hover, m.planId, m.step);
        const color = hl
          ? colors.accent
          : m.out && layers.limits
            ? colors.bad
            : m.verdict === "blocked"
              ? colors.bad
              : m.verdict === "confirm" || m.kind === "probe"
                ? colors.warn
                : colors.path;
        const g = new THREE.BufferGeometry().setFromPoints(m.points.map(v3));
        const mat = m.kind === "rapid" ? new THREE.LineDashedMaterial({ color, dashSize: 3, gapSize: 2 }) : new THREE.LineBasicMaterial({ color });
        const line = new THREE.Line(g, mat);
        if (m.kind === "rapid") line.computeLineDistances();
        c.plan.add(line);
        if (m.kind === "probe") {
          const end = m.points[m.points.length - 1]!;
          const s = new THREE.Mesh(new THREE.SphereGeometry(hl ? 2.4 : 1.8, 16, 12), new THREE.MeshBasicMaterial({ color }));
          s.position.copy(v3(end));
          c.plan.add(s);
        }
      }
    }
    c.render();
  }, [scene.planMoves, hover, colors, layers.plan, layers.limits]);

  // --- stock, origins, probe hits ---
  useEffect(() => {
    const c = ctx.current;
    if (!c) return;
    disposeGroup(c.marks);
    if (layers.stock && scene.stock) {
      const st = scene.stock;
      const b = stockBox(st.model);
      const mat = new THREE.MeshStandardMaterial({
        color: colors.stock,
        transparent: true,
        opacity: st.inferred ? 0.25 : colors.dark ? 0.5 : 0.4,
        metalness: colors.dark ? 0.6 : 0.2,
        roughness: colors.dark ? 0.4 : 0.7,
        depthWrite: false,
      });
      let geo: THREE.BufferGeometry;
      const m = st.model;
      if (m.kind === "cylinder") {
        geo = new THREE.CylinderGeometry(m.diameter / 2, m.diameter / 2, m.length, 40);
        if (m.axis !== "y") geo.rotateZ(Math.PI / 2); // cylinder is along Y by default
      } else {
        geo = new THREE.BoxGeometry(b.max.x - b.min.x, b.max.y - b.min.y, b.max.z - b.min.z);
      }
      const mesh = new THREE.Mesh(geo, mat);
      mesh.position.set((b.min.x + b.max.x) / 2, (b.min.y + b.max.y) / 2, (b.min.z + b.max.z) / 2);
      c.marks.add(mesh);
      const edges = new THREE.LineSegments(
        new THREE.EdgesGeometry(geo, 20),
        st.inferred ? new THREE.LineDashedMaterial({ color: colors.stock, dashSize: 2, gapSize: 1.5 }) : new THREE.LineBasicMaterial({ color: colors.stock }),
      );
      if (st.inferred) edges.computeLineDistances();
      edges.position.copy(mesh.position);
      c.marks.add(edges);
    }
    if (layers.origins) {
      for (const o of scene.origins) {
        const len = o.active ? 12 : 8;
        const pts = [v3(o.pos), v3({ ...o.pos, x: o.pos.x + len }), v3(o.pos), v3({ ...o.pos, y: o.pos.y + len }), v3(o.pos), v3({ ...o.pos, z: o.pos.z + len })];
        const g = new THREE.BufferGeometry().setFromPoints(pts);
        c.marks.add(new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color: colors.ok, transparent: !o.active, opacity: o.active ? 1 : 0.6 })));
        const dot = new THREE.Mesh(new THREE.SphereGeometry(o.active ? 1.4 : 1, 12, 8), new THREE.MeshBasicMaterial({ color: colors.ok }));
        dot.position.copy(v3(o.pos));
        c.marks.add(dot);
      }
    }
    if (layers.probe) {
      for (const h of scene.probes) {
        const s = new THREE.Mesh(new THREE.SphereGeometry(1.4, 14, 10), new THREE.MeshBasicMaterial({ color: colors.warn }));
        s.position.copy(v3(h.pos));
        c.marks.add(s);
      }
    }
    c.render();
  }, [scene.stock, scene.origins, scene.probes, colors, layers.stock, layers.origins, layers.probe]);

  // --- live tool ---
  const tp3 = scene.tool?.pos;
  const tx = tp3?.x, ty = tp3?.y, tz = tp3?.z;
  useEffect(() => {
    const c = ctx.current;
    if (!c) return;
    disposeGroup(c.tool);
    if (tx !== undefined && ty !== undefined && tz !== undefined) {
      const metal = new THREE.MeshStandardMaterial({ color: colors.tool, metalness: 0.8, roughness: 0.3 });
      const bit = new THREE.Mesh(new THREE.CylinderGeometry(1.6, 1.6, 22, 20).rotateX(Math.PI / 2), metal);
      bit.position.set(tx, ty, tz + 11);
      const holder = new THREE.Mesh(
        new THREE.CylinderGeometry(7, 7, 18, 28).rotateX(Math.PI / 2),
        new THREE.MeshStandardMaterial({ color: colors.faint, metalness: 0.5, roughness: 0.5, transparent: true, opacity: 0.85 }),
      );
      holder.position.set(tx, ty, tz + 22 + 9);
      c.tool.add(bit, holder);
    }
    c.render();
  }, [tx, ty, tz, colors]);

  return (
    <div className="bed3d" ref={host}>
      {error && <div className="bed-msg bad">{error}</div>}
    </div>
  );
}
