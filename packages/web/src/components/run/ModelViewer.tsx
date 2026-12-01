/**
 * Small orbitable viewer for one part model file (lazy chunk with three.js). Model units, Z up,
 * with the model's own origin marked. Renders on demand.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { cssVar, useResolvedTheme } from "../../theme.ts";
import { meshBounds } from "../../bed/model.ts";
import { useModelMesh, VIEWER_MAX_TRIANGLES } from "../../model/load.ts";

const color = (name: string, fallback: string) => {
  const v = cssVar(name);
  return new THREE.Color(/^#[0-9a-f]{6}$/i.test(v) ? v : fallback);
};

export default function ModelViewer({ partId, file, version }: { partId: string; file: string; version: string | undefined }) {
  const host = useRef<HTMLDivElement>(null);
  const load = useModelMesh(partId, file, version, VIEWER_MAX_TRIANGLES);
  const mesh = load?.state === "ready" ? load.mesh : undefined;
  const theme = useResolvedTheme();
  // <html data-theme> is applied in an App effect after ours: re-read colours once it changes
  const [applied, setApplied] = useState(() => document.documentElement.dataset["theme"] ?? "dark");
  useEffect(() => {
    const root = document.documentElement;
    const mo = new MutationObserver(() => setApplied(root.dataset["theme"] ?? "dark"));
    mo.observe(root, { attributes: true, attributeFilter: ["data-theme"] });
    return () => mo.disconnect();
  }, []);
  const [err, setErr] = useState<string | undefined>(undefined);
  const bounds = useMemo(() => (mesh ? meshBounds(mesh) : undefined), [mesh]);

  useEffect(() => {
    const el = host.current;
    if (!el || !mesh) return;
    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    } catch {
      setErr("WebGL is not available in this browser.");
      return;
    }
    renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
    renderer.setClearColor(0x000000, 0);
    el.appendChild(renderer.domElement);
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(35, 1, 0.1, 10000);
    camera.up.set(0, 0, 1);
    const controls = new OrbitControls(camera, renderer.domElement);
    scene.add(new THREE.AmbientLight(0xffffff, 0.9));
    const sun = new THREE.DirectionalLight(0xffffff, 1.6);
    sun.position.set(1, -2, 3);
    scene.add(sun);
    const back = new THREE.DirectionalLight(0xffffff, 0.5);
    back.position.set(-2, 1, -1);
    scene.add(back);
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.BufferAttribute(mesh.positions, 3));
    g.setIndex(new THREE.BufferAttribute(mesh.index, 1));
    g.computeVertexNormals();
    const mat = new THREE.MeshStandardMaterial({ color: color("--model", "#d4a95e"), metalness: 0.35, roughness: 0.5, side: THREE.DoubleSide });
    const m = new THREE.Mesh(g, mat);
    const edgeMat = new THREE.LineBasicMaterial({ color: color("--line2", "#333944"), transparent: true, opacity: 0.6 });
    const edges = new THREE.LineSegments(new THREE.EdgesGeometry(g, 35), edgeMat);
    scene.add(m, edges);
    g.computeBoundingSphere();
    const bs = g.boundingSphere ?? new THREE.Sphere(new THREE.Vector3(), 10);
    const r = Math.max(bs.radius, 1);
    // model origin axes (X red-ish = accent, Y = ok, Z = path), sized to the part
    const len = r * 0.35;
    const axes = new THREE.Group();
    for (const [dir, c] of [
      [new THREE.Vector3(1, 0, 0), color("--accent", "#ff7a1a")],
      [new THREE.Vector3(0, 1, 0), color("--ok", "#3ecf8e")],
      [new THREE.Vector3(0, 0, 1), color("--path", "#38bdf8")],
    ] as const) {
      axes.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), dir.clone().multiplyScalar(len)]), new THREE.LineBasicMaterial({ color: c })));
    }
    scene.add(axes);
    const dist = (r / Math.sin((camera.fov * Math.PI) / 360)) * 1.15;
    camera.position.copy(bs.center).add(new THREE.Vector3(1, -1.4, 0.9).normalize().multiplyScalar(dist));
    camera.near = dist / 100;
    camera.far = dist * 20;
    camera.updateProjectionMatrix();
    controls.target.copy(bs.center);
    controls.update();
    let raf = 0;
    const render = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => renderer.render(scene, camera));
    };
    controls.addEventListener("change", render);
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
      scene.traverse((o) => {
        const x = o as THREE.Mesh;
        x.geometry?.dispose();
        const mm = x.material as THREE.Material | THREE.Material[] | undefined;
        if (Array.isArray(mm)) mm.forEach((q) => q.dispose());
        else mm?.dispose();
      });
      renderer.dispose();
      renderer.domElement.remove();
    };
  }, [mesh, theme, applied]);

  const size = bounds ? `${(bounds.max.x - bounds.min.x).toFixed(1)} × ${(bounds.max.y - bounds.min.y).toFixed(1)} × ${(bounds.max.z - bounds.min.z).toFixed(1)}` : undefined;
  return (
    <div className="rn-model">
      <div className="rn-model-view" ref={host}>
        {load?.state === "loading" && <div className="rn-model-msg rn-faint">Loading {file}…</div>}
        {load?.state === "error" && <div className="rn-model-msg bad">{load.message}</div>}
        {err && <div className="rn-model-msg bad">{err}</div>}
      </div>
      {mesh && (
        <div className="rn-faint mono rn-model-meta">
          {size} model units · {(mesh.index.length / 3).toLocaleString()} triangles
          {mesh.index.length / 3 < mesh.sourceTriangles ? ` (of ${mesh.sourceTriangles.toLocaleString()})` : ""}
        </div>
      )}
    </div>
  );
}
