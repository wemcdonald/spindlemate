import { useEffect, useRef, useState } from "react";
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { MOVE_KIND_INDEX } from "@mc/gcode";
import { useStore } from "../store.ts";
import { fmtSize, hm } from "../util.ts";
import type { PreviewData } from "../preview/build.ts";

type View = "top" | "iso" | "front";

const K = MOVE_KIND_INDEX;
const COLORS = {
  feed: new THREE.Color(0x4ade80),
  plunge: new THREE.Color(0xfb923c),
  probe: new THREE.Color(0xe879f9),
  rapid: new THREE.Color(0x5b6678),
};

function parse(text: string): Promise<PreviewData> {
  return new Promise((resolve, reject) => {
    let worker: Worker | undefined;
    const fallback = () => {
      worker?.terminate();
      import("../preview/build.ts").then((m) => resolve(m.build(text)), reject);
    };
    try {
      worker = new Worker(new URL("../preview/previewWorker.ts", import.meta.url), { type: "module" });
      worker.onmessage = (e: MessageEvent<PreviewData>) => {
        resolve(e.data);
        worker?.terminate();
      };
      worker.onerror = fallback;
      worker.postMessage(text);
    } catch {
      fallback();
    }
  });
}

interface Scene3 {
  renderer: THREE.WebGLRenderer;
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  controls: OrbitControls;
  path: THREE.Group;
  grid: THREE.Group;
  tool: THREE.Mesh;
  box: THREE.Box3;
  render: () => void;
}

function buildGeometry(d: PreviewData): { group: THREE.Group; box: THREE.Box3 } {
  const n = d.kinds.length;
  const cut: number[] = [], cutC: number[] = [], rap: number[] = [];
  const p = d.positions;
  for (let i = 0; i < n; i++) {
    const b = i * 6;
    const k = d.kinds[i]!;
    if (k === K.rapid || k === K.home || k === K.jog) {
      for (let j = 0; j < 6; j++) rap.push(p[b + j]!);
      continue;
    }
    const plunge = k === K.feed && p[b]! === p[b + 3]! && p[b + 1]! === p[b + 4]! && p[b + 5]! < p[b + 2]!;
    const c = k === K.probe ? COLORS.probe : plunge ? COLORS.plunge : COLORS.feed;
    for (let j = 0; j < 6; j++) cut.push(p[b + j]!);
    cutC.push(c.r, c.g, c.b, c.r, c.g, c.b);
  }
  const group = new THREE.Group();
  const box = new THREE.Box3();
  for (let i = 0; i < p.length; i += 3) box.expandByPoint(new THREE.Vector3(p[i]!, p[i + 1]!, p[i + 2]!));
  const size = box.isEmpty() ? 100 : Math.max(box.getSize(new THREE.Vector3()).length(), 1);
  if (cut.length) {
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.Float32BufferAttribute(cut, 3));
    g.setAttribute("color", new THREE.Float32BufferAttribute(cutC, 3));
    group.add(new THREE.LineSegments(g, new THREE.LineBasicMaterial({ vertexColors: true })));
  }
  if (rap.length) {
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.Float32BufferAttribute(rap, 3));
    const l = new THREE.LineSegments(g, new THREE.LineDashedMaterial({ color: COLORS.rapid, dashSize: size / 200, gapSize: size / 300, transparent: true, opacity: 0.7 }));
    l.computeLineDistances();
    group.add(l);
  }
  return { group, box };
}

function makeGrid(box: THREE.Box3): THREE.Group {
  const g = new THREE.Group();
  const ext = box.isEmpty() ? 100 : Math.max(box.max.x, box.max.y, -box.min.x, -box.min.y, 50);
  const step = ext > 400 ? 50 : ext > 100 ? 20 : 10;
  const half = Math.ceil(ext / step) * step;
  const grid = new THREE.GridHelper(half * 2, (half * 2) / step, 0x3a4556, 0x252d3a);
  grid.rotation.x = Math.PI / 2;
  g.add(grid);
  g.add(new THREE.AxesHelper(Math.max(step, half / 4)));
  return g;
}

function fit(s: Scene3, view: View): void {
  const box = s.box.isEmpty() ? new THREE.Box3(new THREE.Vector3(-50, -50, 0), new THREE.Vector3(50, 50, 0)) : s.box;
  const c = box.getCenter(new THREE.Vector3());
  const r = Math.max(box.getSize(new THREE.Vector3()).length() / 2, 5);
  const dist = r / Math.sin((s.camera.fov * Math.PI) / 360) * 1.1;
  const dir = view === "top" ? new THREE.Vector3(0, -0.0005, 1) : view === "front" ? new THREE.Vector3(0, -1, 0.0005) : new THREE.Vector3(1, -1, 0.9);
  s.camera.position.copy(c).addScaledVector(dir.normalize(), dist);
  s.camera.near = dist / 1000;
  s.camera.far = dist * 20;
  s.camera.updateProjectionMatrix();
  s.controls.target.copy(c);
  s.controls.update();
  s.render();
}

export default function PreviewPanel() {
  const { previewId, library, status, connection } = useStore();
  const file = library.find((f) => f.id === previewId);
  const host = useRef<HTMLDivElement>(null);
  const sc = useRef<Scene3 | undefined>(undefined);
  const [state, setState] = useState<{ msg: string; error: boolean } | undefined>({ msg: "Loading...", error: false });
  const [segments, setSegments] = useState(0);

  // scene lifecycle
  useEffect(() => {
    const el = host.current;
    if (!el) return;
    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({ antialias: true });
    } catch {
      setState({ msg: "WebGL is not available", error: true });
      return;
    }
    renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
    renderer.setClearColor(0x0f1216);
    el.appendChild(renderer.domElement);
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(45, 1, 0.1, 10000);
    camera.up.set(0, 0, 1);
    const controls = new OrbitControls(camera, renderer.domElement);
    const tool = new THREE.Mesh(
      new THREE.ConeGeometry(2, 8, 16).rotateX(-Math.PI / 2).translate(0, 0, 4),
      new THREE.MeshBasicMaterial({ color: 0xfacc15 }),
    );
    tool.visible = false;
    scene.add(tool);
    let raf = 0;
    const render = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => renderer.render(scene, camera));
    };
    controls.addEventListener("change", render);
    const s: Scene3 = { renderer, scene, camera, controls, tool, render, box: new THREE.Box3(), path: new THREE.Group(), grid: new THREE.Group() };
    sc.current = s;
    const ro = new ResizeObserver(() => {
      const w = el.clientWidth, h = el.clientHeight;
      renderer.setSize(w, h);
      camera.aspect = w / Math.max(h, 1);
      camera.updateProjectionMatrix();
      render();
    });
    ro.observe(el);
    return () => {
      ro.disconnect();
      cancelAnimationFrame(raf);
      controls.dispose();
      scene.traverse((o) => {
        const m = o as THREE.Mesh;
        m.geometry?.dispose();
      });
      renderer.dispose();
      renderer.domElement.remove();
      sc.current = undefined;
    };
  }, []);

  // load file
  useEffect(() => {
    if (!previewId) return;
    let dead = false;
    setState({ msg: "Loading...", error: false });
    (async () => {
      try {
        const res = await fetch(`/api/files/${encodeURIComponent(previewId)}/content`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const text = await res.text();
        if (!dead) setState({ msg: "Interpreting...", error: false });
        const d = await parse(text);
        if (dead) return;
        const s = sc.current;
        if (!s) return;
        for (const old of [s.path, s.grid]) {
          s.scene.remove(old);
          old.traverse((o) => (o as THREE.Mesh).geometry?.dispose());
        }
        const { group, box } = buildGeometry(d);
        s.path = group;
        s.box = box;
        s.grid = makeGrid(box);
        s.scene.add(group, s.grid);
        setSegments(d.kinds.length);
        setState(d.kinds.length === 0 ? { msg: "No toolpath in file", error: false } : undefined);
        fit(s, "iso");
      } catch (e) {
        if (!dead) setState({ msg: `Preview failed: ${e instanceof Error ? e.message : String(e)}`, error: true });
      }
    })();
    return () => {
      dead = true;
    };
  }, [previewId]);

  // live tool marker
  useEffect(() => {
    const s = sc.current;
    if (!s) return;
    const w = status?.wpos;
    const show = connection === "connected" && w !== undefined && Number.isFinite(w.x) && Number.isFinite(w.y) && Number.isFinite(w.z);
    s.tool.visible = show;
    if (show) {
      s.tool.position.set(w.x, w.y, w.z);
      const size = s.box.isEmpty() ? 100 : Math.max(s.box.getSize(new THREE.Vector3()).length(), 20);
      s.tool.scale.setScalar(size / 100);
    }
    s.render();
  }, [status?.wpos.x, status?.wpos.y, status?.wpos.z, connection]);

  const st = file?.stats;
  return (
    <section className="panel preview">
      <header className="panel-head">
        <span className="fname">Preview{file ? `: ${file.name}` : ""}</span>
        <span className="seg">
          {(["top", "iso", "front"] as View[]).map((v) => (
            <button key={v} onClick={() => sc.current && fit(sc.current, v)}>{v}</button>
          ))}
          <button onClick={() => sc.current && fit(sc.current, "iso")}>Fit</button>
          <button onClick={() => useStore.setState({ previewId: undefined })}>Close</button>
        </span>
      </header>
      <div className="viewport" ref={host}>
        {state && <div className={`vp-msg ${state.error ? "bad" : "dim"}`}>{state.msg}</div>}
      </div>
      <div className="panel-body small legend">
        <span><i style={{ background: "#4ade80" }} /> feed/arc</span>
        <span><i style={{ background: "#fb923c" }} /> plunge</span>
        <span><i style={{ background: "#e879f9" }} /> probe</span>
        <span><i style={{ background: "#5b6678" }} /> rapid</span>
        <span><i style={{ background: "#facc15" }} /> tool</span>
        <div>
          {file ? `${fmtSize(file.size)}` : ""} · {segments.toLocaleString()} segments
          {st && (
            <>
              {" "}· {st.lines} lines · est {hm(st.estimatedSec)}
              {st.bounds && ` · X ${st.bounds.min.x.toFixed(1)}..${st.bounds.max.x.toFixed(1)} Y ${st.bounds.min.y.toFixed(1)}..${st.bounds.max.y.toFixed(1)} Z ${st.bounds.min.z.toFixed(1)}..${st.bounds.max.z.toFixed(1)}`}
              {` · ${st.tools.map((t) => `T${t}`).join(" ") || "no tools"} · ${st.warnings} warn / ${st.errors} err`}
            </>
          )}
        </div>
      </div>
    </section>
  );
}
