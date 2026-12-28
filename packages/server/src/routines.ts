import type { PlanInput, StepInput } from "@spindlemate/protocol";

/**
 * Built-in probing routines expressed as plans, so they go through the same classifier and
 * executor as copilot/MCP plans (auto for retract + XY at clearance, confirm for every descent).
 *
 * Z1 firmware facts (research/probing-wcs.md): G38.x axis words are relative deltas; results come
 * back as `[PRB:x,y,z:1]` in machine coordinates; a G38.2 miss raises alarm 3. All moves here are
 * machine coordinates (G53) or short relative moves, so they don't depend on the active WCS.
 * Every descent asks first.
 *
 * Probe registration (brief incident 1, ui-design section 6 item 3): the machine must have the probe
 * registered as the active tool (T9999 3D / T0 wired) and its signal check must not have failed.
 * Each probe routine starts with a requirement step that re-reads the tool table (M498, a pure read);
 * the executor re-classifies every step against the live snapshot, so a probe step is blocked if the
 * probe is not registered or its check failed.
 *
 * Zeroing (ui-design section 6 item 2): only ever `G10 L20 P0` (the active WCS). `G10 L20 Pn` into a
 * WCS that is not active adds to it on the Z1, so a routine that targets a setup's WCS selects it on
 * its own step first, then zeroes with P0, then re-reads `$#` and captures the readout to verify.
 */

const f3 = (n: number) => Number(n.toFixed(3)).toString();

/** "right (+X)", "toward the front (-Y)": the Z1's axes as Will sees them from the front. */
function dirWord(axis: string, sign: number): string {
  if (axis === "X") return sign > 0 ? "right (+X)" : "left (-X)";
  if (axis === "Y") return sign > 0 ? "toward the back (+Y)" : "toward the front (-Y)";
  return sign > 0 ? `up (+${axis})` : `down (-${axis})`;
}

export interface ClearanceOpts {
  /** Machine Z for safe XY travel. Default -1 (top of travel). */
  clearanceZ?: number;
}

const retract = (clearanceZ: number): StepInput => ({
  description: `Retract Z to clearance (machine Z ${f3(clearanceZ)})`,
  gcode: [`G90 G53 G0 Z${f3(clearanceZ)}`],
  risk: "low",
});

const travelXY = (x: number, y: number): StepInput => ({
  description: `Move at safe height to machine X${f3(x)} Y${f3(y)}`,
  gcode: [`G90 G53 G0 X${f3(x)} Y${f3(y)}`],
  risk: "low",
});

export interface ProbeZOpts extends ClearanceOpts {
  /** Machine XY to probe at. Omit to probe where the spindle is. */
  x?: number;
  y?: number;
  /** Fast descent before probing (mm below clearance). 0 = probe all the way from clearance. */
  rapidDown?: number;
  /** Max probe travel (mm). */
  maxDepth: number;
  /** Probe feed mm/min. Default 100. */
  feed?: number;
  /** Also set this WCS's Z zero at the contact point (e.g. "G54"). */
  zeroWcs?: string;
  /**
   * Probe from where Z is now, at the current XY (no retract first; `rapidDown` is then relative to
   * here). For a person who has just jogged the probe over the stock: `maxDepth` counts from there.
   */
  fromHere?: boolean;
}

const WCS_NAMES = new Set(["G54", "G55", "G56", "G57", "G58", "G59"]);

/** First step of every probe routine: the probe must be registered and its signal check not failed. */
export const probeRequirement = (): StepInput => ({
  description:
    "Requirement: the probe is registered as the active tool (T9999 3D probe or T0 wired probe) and its signal check has not failed. Re-reads the tool table (M498).",
  gcode: ["M498"],
  risk: "low",
});

/**
 * Zero one or more axes of a WCS at the current position: select it (own step), `G10 L20 P0`, then
 * re-read `$#` and capture the work readout on the first axis (should read the given value).
 */
export function zeroSteps(wcs: string, axes: Partial<Record<"X" | "Y" | "Z", number>>, why: string): StepInput[] {
  if (!WCS_NAMES.has(wcs)) throw new Error(`Unknown WCS ${wcs}`);
  const words = (Object.entries(axes) as ["X" | "Y" | "Z", number][]).map(([a, v]) => `${a}${f3(v)}`);
  if (words.length === 0) throw new Error("zeroSteps: no axes");
  const first = Object.keys(axes)[0]!.toLowerCase() as "x" | "y" | "z";
  return [
    { description: `Select ${wcs} so the zero goes into it (G10 L20 P0 only writes the active WCS)`, gcode: [wcs], risk: "low" },
    { description: `Set ${wcs} ${words.join(" ")} ${why}`, gcode: [`G10 L20 P0 ${words.join(" ")}`], risk: "medium" },
    {
      description: `Verify: re-read the offsets ($#); work ${first.toUpperCase()} should now read ${f3(axes[first.toUpperCase() as "X"]!)}`,
      gcode: ["$#"],
      capture: { kind: "position", name: `${wcs}_${first}_readout`, frame: "work" },
      risk: "low",
    },
  ];
}

export function probeZ(o: ProbeZOpts): PlanInput {
  const cz = o.clearanceZ ?? -1;
  const feed = o.feed ?? 100;
  const here = o.fromHere === true && o.x === undefined && o.y === undefined;
  const steps: StepInput[] = here ? [probeRequirement()] : [probeRequirement(), retract(cz)];
  if (!here && o.x !== undefined && o.y !== undefined) steps.push(travelXY(o.x, o.y));
  if (here && o.rapidDown && o.rapidDown > 0) {
    steps.push({
      description: `Lower quickly ${f3(o.rapidDown)} mm from here`,
      gcode: ["G91", `G0 Z-${f3(o.rapidDown)}`, "G90"],
      expect: "Probe tip still above the stock",
      risk: "high",
    });
  } else if (o.rapidDown && o.rapidDown > 0) {
    steps.push({
      description: `Lower quickly ${f3(o.rapidDown)} mm, to machine Z ${f3(cz - o.rapidDown)}`,
      gcode: [`G90 G53 G0 Z${f3(cz - o.rapidDown)}`],
      expect: "Probe tip still above the stock",
      risk: "high",
    });
  }
  steps.push({
    description: `Probe down up to ${f3(o.maxDepth)} mm at ${feed} mm/min`,
    gcode: [`G38.2 Z-${f3(o.maxDepth)} F${feed}`],
    expect: "Probe touches the top of the stock",
    capture: { kind: "probe", name: "topZ", axis: "z" },
    risk: "high",
  });
  if (o.zeroWcs) steps.push(...zeroSteps(o.zeroWcs, { Z: 0 }, "at the contact point"));
  steps.push({ description: "Back off 2 mm up", gcode: ["G91 G0 Z2", "G90"], risk: "low" });
  steps.push(retract(cz));
  return {
    title: `Probe Z${o.zeroWcs ? ` and zero ${o.zeroWcs}` : ""}`,
    summary: `Check the probe is registered, ${here ? "start from where the probe is now, " : "retract, "}${o.x !== undefined ? "move to the probe point at clearance, " : ""}probe down up to ${f3(o.maxDepth)} mm${o.zeroWcs ? `, select ${o.zeroWcs} and set Z0 at the top (G10 L20 P0), verify the readout` : ""}, retract. Needs the probe registered as the active tool.`,
    steps,
  };
}

export interface StockLengthOpts extends ProbeZOpts {
  /** Machine Z of the reference surface (table / fixture face) the stock sits on. */
  referenceZ: number;
}

/** Probe the top of a part standing on a known reference; length = topZ - referenceZ. */
export function stockLength(o: StockLengthOpts): PlanInput {
  const p = probeZ(o);
  return {
    ...p,
    title: "Measure stock length",
    summary: `${p.summary} Length = contact Z − reference Z (${f3(o.referenceZ)}).`,
  };
}

export interface CornerOpts extends ClearanceOpts {
  /** Approximate machine XY of the stock's front-left corner. */
  cornerX: number;
  cornerY: number;
  /** Machine Z of the stock top (e.g. from a Z probe). */
  topZ: number;
  /** How far below the top to probe the sides (mm). Default 3. */
  depth?: number;
  /** Start this far outside the edge (mm). Default 10. */
  standoff?: number;
  /** Max side probe travel (mm). Default 20. */
  maxTravel?: number;
  feed?: number;
  /** Probe tip radius (mm) to compensate; default 1. */
  tipRadius?: number;
  zeroWcs?: string;
}

/** Front-left corner: probe +X on the left face and +Y on the front face. */
export function cornerXY(o: CornerOpts): PlanInput {
  const cz = o.clearanceZ ?? -1;
  const depth = o.depth ?? 3;
  const so = o.standoff ?? 10;
  const max = o.maxTravel ?? 20;
  const feed = o.feed ?? 100;
  const zProbe = o.topZ - depth;
  const yMid = o.cornerY + so; // a bit in from the corner along the left face
  const xMid = o.cornerX + so;
  const steps: StepInput[] = [
    probeRequirement(),
    retract(cz),
    travelXY(o.cornerX - so, yMid),
    { description: `Lower beside the left face to Z${f3(zProbe)} (machine)`, gcode: [`G90 G53 G0 Z${f3(zProbe)}`], risk: "high", expect: "Probe is left of the stock, below its top" },
    { description: `Probe right (+X) up to ${f3(max)} mm`, gcode: [`G38.2 X${f3(max)} F${feed}`], capture: { kind: "probe", name: "leftX", axis: "x" }, risk: "high" },
    { description: "Back off 2 mm left (-X)", gcode: ["G91 G0 X-2", "G90"], risk: "low" },
    retract(cz),
    travelXY(xMid, o.cornerY - so),
    { description: `Lower in front of the front face to Z${f3(zProbe)} (machine)`, gcode: [`G90 G53 G0 Z${f3(zProbe)}`], risk: "high", expect: "Probe is in front of the stock, below its top" },
    { description: `Probe toward the back (+Y) up to ${f3(max)} mm`, gcode: [`G38.2 Y${f3(max)} F${feed}`], capture: { kind: "probe", name: "frontY", axis: "y" }, risk: "high" },
    { description: "Back off 2 mm toward the front (-Y)", gcode: ["G91 G0 Y-2", "G90"], risk: "low" },
    retract(cz),
  ];
  return {
    title: `Probe front-left corner${o.zeroWcs ? ` and zero ${o.zeroWcs} XY` : ""}`,
    summary: `Probe the left and front faces ${f3(depth)} mm below the top. Corner = (leftX + r, frontY + r) with tip radius r = ${f3(o.tipRadius ?? 1)} mm. Needs the probe registered as the active tool.${o.zeroWcs ? " Zeroing XY is a follow-up step once the corner is known." : ""}`,
    steps,
  };
}

export interface RotaryRunoutOpts extends ClearanceOpts {
  /** Machine XY of the touch point on top of the bar (on the rotary axis). */
  x: number;
  y: number;
  /** A angles to touch at. Default 0, 90, 180, 270; captures are named h<angle> (h0, h90...). */
  angles?: number[];
  /** Fast descent before probing (mm below clearance). */
  rapidDown?: number;
  maxDepth: number;
  feed?: number;
}

/**
 * Rotary chucking check: touch the top of the bar at several A angles (default 4) from the same XY.
 * Runout e = ½√((h0−h180)² + (h90−h270)²); the high side is at atan2(h90−h270, h0−h180).
 * A rotations happen at clearance, each in its own step (the classifier asks before each).
 */
export function rotaryRunout(o: RotaryRunoutOpts): PlanInput {
  const cz = o.clearanceZ ?? -1;
  const feed = o.feed ?? 100;
  const angles = o.angles ?? [0, 90, 180, 270];
  const steps: StepInput[] = [retract(cz), travelXY(o.x, o.y)];
  for (const a of angles) {
    steps.push({ description: `Rotate A to ${f3(a)}° (Z at clearance)`, gcode: [`G0 A${f3(a)}`], risk: "medium", expect: "Bar turns; nothing near the probe" });
    if (o.rapidDown && o.rapidDown > 0) {
      steps.push({ description: `Lower quickly ${f3(o.rapidDown)} mm, to machine Z ${f3(cz - o.rapidDown)}`, gcode: [`G90 G53 G0 Z${f3(cz - o.rapidDown)}`], expect: "Probe tip still above the bar", risk: "high" });
    }
    steps.push({ description: `Probe down up to ${f3(o.maxDepth)} mm at A${f3(a)}°`, gcode: [`G38.2 Z-${f3(o.maxDepth)} F${feed}`], capture: { kind: "probe", name: `h${f3(a).replace(/[^\d]/g, "_")}`, axis: "z" }, risk: "high" });
    steps.push(retract(cz));
  }
  steps.push({ description: "Rotate A back to 0°", gcode: ["G0 A0"], risk: "medium" });
  return {
    title: "Rotary runout check",
    summary: `Touch the top of the bar at A ${angles.map(f3).join("/")}° from X${f3(o.x)} Y${f3(o.y)} and compute the runout. Needs the 3D probe installed.`,
    steps,
  };
}

export interface CenterOpts extends ClearanceOpts {
  /** "boss": a round bar or pin, touched from outside; "bore": a hole, touched from inside. */
  kind: "boss" | "bore";
  /** Approximate machine XY of the centre. */
  x: number;
  y: number;
  /** Approximate diameter (mm). */
  diameter: number;
  /** Machine Z of the top of the boss, or of the face the bore opens in. */
  topZ: number;
  /** How far below the top to touch the sides (mm). Default 3. */
  depth?: number;
  /** Boss only: start this far outside the expected edge (mm). Default 5. */
  standoff?: number;
  /** Longest side touch (mm). Default: standoff + 5 for a boss, radius + 3 for a bore. */
  maxTravel?: number;
  feed?: number;
  /** Probe tip radius (mm). Default 1. Only the diameter depends on it, not the centre. */
  tipRadius?: number;
}

/**
 * Centre of a round boss or bore: four side touches (−X, +X, −Y, +Y) at `depth` below the top.
 * Every touch starts from clearance with its own descent, so no XY move happens below clearance.
 * Captures xMinus/xPlus/yMinus/yPlus (machine coords of the probe centre at contact).
 * Centre = ((xMinus + xPlus)/2, (yMinus + yPlus)/2), whatever the tip radius.
 * Diameter = xPlus − xMinus − 2r for a boss, + 2r for a bore.
 */
export function centerXY(o: CenterOpts): PlanInput {
  if (o.kind !== "boss" && o.kind !== "bore") throw new Error(`centerXY kind must be "boss" or "bore", not "${String(o.kind)}"`);
  if (!(o.diameter > 0)) throw new Error("centerXY diameter must be > 0");
  const cz = o.clearanceZ ?? -1;
  const depth = o.depth ?? 3;
  const feed = o.feed ?? 100;
  const r = o.tipRadius ?? 1;
  const R = o.diameter / 2;
  const zProbe = o.topZ - depth;
  const boss = o.kind === "boss";
  const so = o.standoff ?? 5;
  if (!boss && R - r <= 0.5) throw new Error(`centerXY: a ${f3(o.diameter)} mm bore is too small for a ${f3(2 * r)} mm tip`);
  const travel = o.maxTravel ?? (boss ? so + 5 : R + 3);
  const sides: { name: string; axis: "X" | "Y"; dir: 1 | -1; label: string }[] = [
    { name: "xMinus", axis: "X", dir: -1, label: "−X side" },
    { name: "xPlus", axis: "X", dir: 1, label: "+X side" },
    { name: "yMinus", axis: "Y", dir: -1, label: "−Y side" },
    { name: "yPlus", axis: "Y", dir: 1, label: "+Y side" },
  ];
  const steps: StepInput[] = [probeRequirement(), retract(cz)];
  for (const sd of sides) {
    // boss: start outside that side and probe toward the centre; bore: start at the centre and probe out
    const off = boss ? sd.dir * (R + so) : 0;
    const sx = sd.axis === "X" ? o.x + off : o.x;
    const sy = sd.axis === "Y" ? o.y + off : o.y;
    const toward = boss ? -sd.dir : sd.dir;
    steps.push(travelXY(sx, sy));
    steps.push({
      description: `Lower ${boss ? `beside the ${sd.label}` : "into the bore"} to Z${f3(zProbe)} (machine, ${f3(depth)} mm below the top)`,
      gcode: [`G90 G53 G0 Z${f3(zProbe)}`],
      risk: "high",
      expect: boss ? `Probe is ${f3(so)} mm outside the ${sd.label}, below the top` : "Probe is inside the bore, clear of the wall",
    });
    steps.push({
      description: `Probe ${dirWord(sd.axis, toward)} up to ${f3(travel)} mm to the ${sd.label}`,
      gcode: [`G38.2 ${sd.axis}${f3(toward * travel)} F${feed}`],
      capture: { kind: "probe", name: sd.name, axis: sd.axis === "X" ? "x" : "y" },
      risk: "high",
    });
    steps.push({ description: `Back off 2 mm ${dirWord(sd.axis, -toward)}`, gcode: [`G91 G0 ${sd.axis}${f3(-toward * 2)}`, "G90"], risk: "low" });
    steps.push(retract(cz));
  }
  const what = boss ? "boss" : "bore";
  return {
    title: `Find the ${what} centre (XY)`,
    summary:
      `Touch the ${what} near X${f3(o.x)} Y${f3(o.y)} (⌀${f3(o.diameter)}) on four sides, ${f3(depth)} mm below the top. ` +
      `Centre = ((xMinus + xPlus)/2, (yMinus + yPlus)/2); diameter = xPlus - xMinus ${boss ? "-" : "+"} 2 × ${f3(r)} (tip radius). ` +
      "Needs the probe registered as the active tool.",
    steps,
  };
}

export type RoutineName = "probeZ" | "stockLength" | "cornerXY" | "rotaryRunout" | "centerXY";
export type RoutineParams =
  | { routine: "probeZ"; opts: ProbeZOpts }
  | { routine: "stockLength"; opts: StockLengthOpts }
  | { routine: "cornerXY"; opts: CornerOpts }
  | { routine: "rotaryRunout"; opts: RotaryRunoutOpts }
  | { routine: "centerXY"; opts: CenterOpts };

export function buildRoutine(r: RoutineParams): PlanInput {
  switch (r.routine) {
    case "probeZ":
      return probeZ(r.opts);
    case "stockLength":
      return stockLength(r.opts);
    case "cornerXY":
      return cornerXY(r.opts);
    case "rotaryRunout":
      return rotaryRunout(r.opts);
    case "centerXY":
      return centerXY(r.opts);
  }
}
