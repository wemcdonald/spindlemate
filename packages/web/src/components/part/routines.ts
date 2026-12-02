/**
 * The server's built-in probe routines (packages/server/src/routines.ts), as the step editor
 * offers them: plain names, their settings, and the values each one captures (usable by the
 * step's outputs and by later steps as `opId.name`).
 */

export interface RoutineParam {
  key: string;
  label: string;
  hint: string;
  required: boolean;
  /** Text (a WCS name), not a number or expression. */
  text?: boolean;
}

export interface RoutineInfo {
  id: string;
  label: string;
  what: string;
  params: RoutineParam[];
  captures: { name: string; what: string }[];
}

const clearance: RoutineParam = { key: "clearanceZ", label: "Clearance Z", hint: "Machine Z for moves between touches (default -1, top of travel)", required: false };
const feed: RoutineParam = { key: "feed", label: "Probe feed", hint: "mm/min (default 100)", required: false };

export const ROUTINES: RoutineInfo[] = [
  {
    id: "probeZ",
    label: "Touch the top (Z)",
    what: "Probes straight down and records where it touched.",
    params: [
      { key: "x", label: "X", hint: "Machine X to probe at (blank: where the spindle is)", required: false },
      { key: "y", label: "Y", hint: "Machine Y to probe at (blank: where the spindle is)", required: false },
      { key: "rapidDown", label: "Fast drop", hint: "mm to drop fast before probing (0 = probe from clearance)", required: false },
      { key: "maxDepth", label: "Max depth", hint: "How far down it may probe, mm", required: true },
      feed,
      { key: "zeroWcs", label: "Set zero in", hint: "Also set this WCS's Z zero at the touch (e.g. G54)", required: false, text: true },
      clearance,
    ],
    captures: [{ name: "topZ", what: "machine Z where it touched" }],
  },
  {
    id: "stockLength",
    label: "Stock length",
    what: "Touches the top and works out the length from a reference surface.",
    params: [
      { key: "x", label: "X", hint: "Machine X to probe at", required: false },
      { key: "y", label: "Y", hint: "Machine Y to probe at", required: false },
      { key: "referenceZ", label: "Reference Z", hint: "Machine Z of the surface the stock sits on", required: true },
      { key: "maxDepth", label: "Max depth", hint: "How far down it may probe, mm", required: true },
      feed,
      clearance,
    ],
    captures: [{ name: "topZ", what: "machine Z where it touched" }],
  },
  {
    id: "cornerXY",
    label: "Front-left corner (XY)",
    what: "Touches the left and front faces and records the corner.",
    params: [
      { key: "cornerX", label: "Corner X", hint: "Rough machine X of the corner", required: true },
      { key: "cornerY", label: "Corner Y", hint: "Rough machine Y of the corner", required: true },
      { key: "topZ", label: "Top Z", hint: "Machine Z of the stock top (often from an earlier probe)", required: true },
      { key: "depth", label: "Depth", hint: "How far below the top to touch the sides (default 3)", required: false },
      { key: "standoff", label: "Standoff", hint: "Start this far outside the edge (default 10)", required: false },
      { key: "maxTravel", label: "Max travel", hint: "Longest side touch, mm (default 20)", required: false },
      { key: "tipRadius", label: "Tip radius", hint: "Probe tip radius to allow for (default 1)", required: false },
      feed,
      { key: "zeroWcs", label: "Set zero in", hint: "Also set this WCS's X and Y zero at the corner", required: false, text: true },
      clearance,
    ],
    captures: [
      { name: "leftX", what: "machine X of the left face" },
      { name: "frontY", what: "machine Y of the front face" },
    ],
  },
  {
    id: "rotaryRunout",
    label: "Bar runout (rotary)",
    what: "Touches the top of a bar at 0, 90, 180 and 270° on A.",
    params: [
      { key: "x", label: "X", hint: "Machine X of the touch point on the bar", required: true },
      { key: "y", label: "Y", hint: "Machine Y of the touch point (on the rotary axis)", required: true },
      { key: "rapidDown", label: "Fast drop", hint: "mm to drop fast before probing", required: false },
      { key: "maxDepth", label: "Max depth", hint: "How far down it may probe, mm", required: true },
      feed,
      clearance,
    ],
    captures: [
      { name: "h0", what: "top Z at A 0°" },
      { name: "h90", what: "top Z at A 90°" },
      { name: "h180", what: "top Z at A 180°" },
      { name: "h270", what: "top Z at A 270°" },
    ],
  },
];

export function routineInfo(id: string | undefined): RoutineInfo | undefined {
  return ROUTINES.find((r) => r.id === id);
}
