/**
 * A small, generated (not copyrighted) STL for the demo menorah insert: a solid of revolution about
 * +X, in the rotary setup's work frame (X0 = free face, the axis on Y0 Z0, the part runs toward -X
 * into the chuck): a Ø20 press-fit stem 22 mm long, then a Ø32 flange 8 mm thick with a 6 mm deep
 * candle dish in its back face.
 */

/** Profile as (x, r) points from the free-face centre, around the outside, back to the axis. */
export const MENORAH_PROFILE: readonly [number, number][] = [
  [0, 0],
  [0, 10], // free face of the stem
  [-22, 10], // stem Ø20
  [-22, 16], // flange shoulder
  [-30, 16], // flange Ø32, 8 thick
  [-30, 13], // dish rim
  [-28.5, 10],
  [-26.5, 6],
  [-25, 3],
  [-24, 0], // dish bottom, 6 deep
];

type V = [number, number, number];

/** Binary STL of the profile revolved about the X axis (outward normals, `segments` around). */
export function revolveStl(profile: readonly [number, number][], segments = 48, name = "menorah-insert (generated)"): Uint8Array {
  const tris: [V, V, V][] = [];
  const pt = (x: number, r: number, k: number): V => {
    const a = (2 * Math.PI * k) / segments;
    return [x, r * Math.cos(a), r * Math.sin(a)];
  };
  for (let i = 0; i + 1 < profile.length; i++) {
    const [x0, r0] = profile[i]!;
    const [x1, r1] = profile[i + 1]!;
    for (let k = 0; k < segments; k++) {
      const a0 = pt(x0, r0, k), a1 = pt(x0, r0, k + 1), b0 = pt(x1, r1, k), b1 = pt(x1, r1, k + 1);
      // Profile runs clockwise in the (x, r) plane seen from +angle, so (a0, a1, b1, b0) faces out.
      if (r0 > 0) tris.push([a0, b1, a1]);
      if (r1 > 0) tris.push([a0, b0, b1]);
    }
  }
  const buf = new ArrayBuffer(84 + tris.length * 50);
  const dv = new DataView(buf);
  const header = new TextEncoder().encode(name.slice(0, 79));
  new Uint8Array(buf, 0, 80).set(header);
  dv.setUint32(80, tris.length, true);
  let o = 84;
  for (const [a, b, c] of tris) {
    const u: V = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    const v: V = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
    const n: V = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
    const len = Math.hypot(n[0], n[1], n[2]) || 1;
    for (const f of [n[0] / len, n[1] / len, n[2] / len, ...a, ...b, ...c]) {
      dv.setFloat32(o, f, true);
      o += 4;
    }
    dv.setUint16(o, 0, true);
    o += 2;
  }
  return new Uint8Array(buf);
}

export function menorahInsertStl(): Uint8Array {
  return revolveStl(MENORAH_PROFILE);
}
