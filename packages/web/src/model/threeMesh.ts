/** MeshData → three.js geometries (used only by the lazy 3D chunks). */
import * as THREE from "three";
import { toCreasedNormals } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import type { MeshData } from "../bed/model.ts";

/**
 * `surface`: shaded geometry with normals creased at 30° (flat faces stay flat, round faces stay
 * smooth; welded CAD meshes otherwise shade across sharp edges). `edges`: feature edges at 35°.
 */
export function meshGeometries(mesh: MeshData): { surface: THREE.BufferGeometry; edges: THREE.BufferGeometry } {
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.BufferAttribute(mesh.positions, 3));
  g.setIndex(new THREE.BufferAttribute(mesh.index, 1));
  const edges = new THREE.EdgesGeometry(g, 35);
  const surface = toCreasedNormals(g, (30 * Math.PI) / 180);
  g.dispose();
  surface.computeBoundingSphere();
  return { surface, edges };
}
