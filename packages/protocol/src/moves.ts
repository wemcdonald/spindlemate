import type { JogAxis } from "./api.js";
import type { SafetyConfig, Vec3 } from "./plan.js";

/**
 * Manual moves shared by the web UI and the server: the "Move by" amount and the Go to targets
 * (Studio's quick moves). Pure; the server re-checks everything before it sends a line.
 *
 * Firmware facts (MakeraZ1Firmware ATCHandler.cpp, the M496 handler and its main-loop branch):
 *  - `M496.1` raises Z to the clearance height, then goes to the clearance position (Y first, then X,
 *    when the 4th axis is on).
 *  - `M496.2` raises Z, then goes to work X0 Y0 of the active work offset. With the 4th axis on it
 *    also turns A to work 0 (after unwinding whole turns).
 *  - `M496.3` / `M496.4` raise Z, then go to anchor 1 / anchor 2 (machine positions from the config).
 *  - `M496.5 X.. Y..` (work position) only moves when an A value is given as well; without one the
 *    firmware raises Z and stops. So "Go to X/Y" sends its own two lines instead.
 */

export type GoTarget = "zTop" | "park" | "workHome" | "anchor1" | "anchor2" | "workXY";

export interface GoToRequest {
  target: GoTarget;
  /** work X/Y for "workXY" */
  x?: number | undefined;
  y?: number | undefined;
}

export interface GoTargetInfo {
  target: GoTarget;
  /** human name first */
  label: string;
  /** one line: where it goes */
  detail: string;
}

export const GO_TARGETS: readonly GoTargetInfo[] = [
  { target: "zTop", label: "Raise Z to the top", detail: "Z only: X and Y stay where they are" },
  { target: "workHome", label: "Work origin", detail: "X0 Y0 of the active work origin" },
  { target: "park", label: "Park", detail: "The clearance position, clear of the work" },
  { target: "anchor1", label: "Anchor 1", detail: "The corner stop on the bed" },
  { target: "anchor2", label: "Anchor 2", detail: "The second anchor (offset from anchor 1)" },
];

const n3 = (v: number): string => String(Math.round(v * 1000) / 1000);

/** The lines a Go to sends, in order. `clearanceZ` is the machine Z treated as "top" (safety settings). */
export function goToLines(r: GoToRequest, clearanceZ: number): string[] {
  const up = `G53 G0 Z${n3(clearanceZ)}`;
  switch (r.target) {
    case "zTop":
      return [up];
    case "park":
      return ["M496.1"];
    case "workHome":
      return ["M496.2"];
    case "anchor1":
      return ["M496.3"];
    case "anchor2":
      return ["M496.4"];
    case "workXY": {
      if (r.x === undefined || r.y === undefined || !Number.isFinite(r.x) || !Number.isFinite(r.y)) throw new Error("Go to X/Y needs both an X and a Y (work coordinates, mm)");
      return [up, `G90 G0 X${n3(r.x)} Y${n3(r.y)}`];
    }
  }
}

export interface MoveContext {
  state: string | undefined;
  homed: boolean | undefined;
  /** a job is uploading, running, paused or at a tool change */
  jobActive: boolean;
}

/** Why a Go to can't run now, or undefined when it can. */
export function goToBlock(c: MoveContext): string | undefined {
  if (c.jobActive) return "A job is active";
  if (c.state === undefined) return "No machine status yet";
  if (c.state !== "Idle") return `The machine must be Idle (it is ${c.state})`;
  if (c.homed !== true) return "Home the machine first: these moves go to machine positions";
  return undefined;
}

/**
 * Machine X/Y a work-coordinate X/Y lands on, from the live status (machine − work is the whole
 * offset in use, G92 included). Undefined without positions.
 */
export function workToMachineXY(x: number, y: number, mpos: Vec3 | undefined, wpos: Vec3 | undefined): { x: number; y: number } | undefined {
  if (!mpos || !wpos) return undefined;
  return { x: x + (mpos.x - wpos.x), y: y + (mpos.y - wpos.y) };
}

/** The work X/Y a Go to ends at (work home is X0 Y0), or undefined for targets set in machine coordinates. */
export function goToWorkTarget(r: GoToRequest): { x: number; y: number } | undefined {
  if (r.target === "workHome") return { x: 0, y: 0 };
  if (r.target === "workXY" && r.x !== undefined && r.y !== undefined) return { x: r.x, y: r.y };
  return undefined;
}

/** Why machine X/Y is outside the travel envelope, or undefined when it's inside. */
export function outsideTravel(p: { x: number; y: number }, travel: SafetyConfig["travel"]): string | undefined {
  const bad: string[] = [];
  if (p.x < travel.min.x || p.x > travel.max.x) bad.push(`X (machine ${n3(p.x)}, travel ${travel.min.x} to ${travel.max.x})`);
  if (p.y < travel.min.y || p.y > travel.max.y) bad.push(`Y (machine ${n3(p.y)}, travel ${travel.min.y} to ${travel.max.y})`);
  return bad.length ? `That's outside the machine's travel: ${bad.join(", ")}` : undefined;
}

/**
 * Shorten a relative jog so it ends inside the travel envelope (0.001 mm margin). It never lengthens a
 * move: outside the envelope, moving back in is unrestricted and moving further out returns 0. Returns 0
 * at the limit. A/B and unknown position/travel pass through.
 */
export function clampJog(axis: JogAxis, distance: number, mpos: { x: number; y: number; z: number } | undefined, travel: SafetyConfig["travel"] | undefined): number {
  if (!travel || !mpos || (axis !== "x" && axis !== "y" && axis !== "z")) return distance;
  const cur = mpos[axis];
  const lo = travel.min[axis] + 0.001;
  const hi = travel.max[axis] - 0.001;
  const target = distance > 0 ? Math.min(cur + distance, Math.max(cur, hi)) : Math.max(cur + distance, Math.min(cur, lo));
  return Math.round((target - cur) * 1000) / 1000;
}

/** Parse a typed move amount: "55", "+55", "-12.5", "−3" (Unicode minus). Undefined if not a number or 0. */
export function parseAmount(s: string): number | undefined {
  const t = s.trim().replace(/^−/, "-").replace(/^\+/, "");
  if (t === "" || !/^-?(\d+\.?\d*|\.\d+)$/.test(t)) return undefined;
  const v = Number(t);
  return Number.isFinite(v) && v !== 0 ? v : undefined;
}
