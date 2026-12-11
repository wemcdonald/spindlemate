import type { WcsName } from "makera-z1";

/**
 * Human names for machine codes: show the name first and the code as a small detail ("Work origin 1
 * · G54", "Tool length · TLO"). Shared by the web UI, the server's messages and the copilot prompt.
 */

export interface CodeInfo {
  /** what to call it */
  name: string;
  /** one line: what it does or means */
  meaning: string;
}

export const WORK_ORIGINS: readonly WcsName[] = ["G54", "G55", "G56", "G57", "G58", "G59", "G59.1", "G59.2", "G59.3"];

/** G54 → 1 … G59.3 → 9 */
export function workOriginNumber(w: WcsName): number {
  return WORK_ORIGINS.indexOf(w) + 1;
}

/** "Work origin 1" for G54 … "Work origin 9" for G59.3 */
export function workOriginName(w: WcsName): string {
  return `Work origin ${workOriginNumber(w)}`;
}

/**
 * A work origin whose Z zero was set before the tool setter's reference (REFMZ) moved by `shift` mm.
 * On the Z1 any Z zero (`G10 .. Z`) re-bases that reference to the tool in the spindle, so tools
 * measured afterwards sit `shift` mm lower (positive) or higher against older Z zeros.
 */
export function zRebasedText(w: WcsName, shift: number): string {
  const mm = Math.abs(shift).toFixed(3).replace(/\.?0+$/, "");
  return (
    `${workOriginName(w)} (${w})'s Z zero was set before the tool setter's reference moved ${mm} mm (a Z zero set later with another tool in, such as the laser). ` +
    `Tools measured since go ${mm} mm ${shift > 0 ? "deeper" : "higher"} than that zero meant. Set its Z zero again first`
  );
}

const WORK_ORIGIN_MEANING = "A saved zero point. Programs measure X, Y and Z from the active one.";

export const GLOSSARY: Readonly<Record<string, CodeInfo>> = {
  G53: { name: "Machine-position move", meaning: "Moves in machine coordinates, ignoring work origins." },
  G0: { name: "Rapid move", meaning: "Moves as fast as the machine goes, not cutting." },
  G1: { name: "Cutting move", meaning: "Moves at the feed rate." },
  G90: { name: "Absolute positions", meaning: "Positions are measured from zero." },
  G91: { name: "Relative positions", meaning: "Positions are measured from where the tool is." },
  "G38.2": { name: "Probe toward", meaning: "Moves until the probe touches, then stops (alarm if it never touches)." },
  "G38.3": { name: "Probe toward (no alarm)", meaning: "Moves until the probe touches; no alarm if it doesn't." },
  "G10 L20": { name: "Set work origin here", meaning: "Makes the current position read the given value in a work origin." },
  "G10 L2": { name: "Set work origin to values", meaning: "Writes a work origin's machine coordinates directly." },
  G92: { name: "Temporary shift", meaning: "Shifts the readout without changing the work origin." },
  G28: { name: "Go to clearance", meaning: "Parks at the configured clearance position." },
  M3: { name: "Spindle on", meaning: "Starts the spindle." },
  M5: { name: "Spindle off", meaning: "Stops the spindle." },
  M6: { name: "Tool change", meaning: "Goes to the change position, waits for the new tool, then measures it." },
  "M490.2": { name: "Continue", meaning: "Ends the wait at a manual tool change (same as the front button)." },
  M491: { name: "Measure tool again", meaning: "Measures the tool in the spindle on the tool setter." },
  "M492.3": { name: "Wireless probe check", meaning: "Checks the 3D probe's signal (alarm 12 if it's off or flat)." },
  "M493.2": { name: "Set the tool in the spindle", meaning: "Tells the machine which tool is in, without moving." },
  "M496.1": { name: "Park", meaning: "Raises Z, then goes to the clearance position." },
  "M496.2": { name: "Go to work origin", meaning: "Raises Z, then goes to X0 Y0 of the active work origin." },
  "M496.3": { name: "Go to anchor 1", meaning: "Raises Z, then goes to anchor 1." },
  "M496.4": { name: "Go to anchor 2", meaning: "Raises Z, then goes to anchor 2." },
  M498: { name: "Read tool memory", meaning: "Reports the stored tool, tool length and tool-setter readings." },
  $H: { name: "Home", meaning: "Finds the limit switches so machine positions are known." },
  $X: { name: "Clear alarm", meaning: "Unlocks the machine after an alarm. It doesn't home." },
  "$#": { name: "Read offsets", meaning: "Reports the work origins, tool length and last probe touch." },
  $G: { name: "Read modes", meaning: "Reports the active work origin, units and other modes." },
  $J: { name: "Jog", meaning: "A jog move that can be stopped part way." },
  TLO: { name: "Tool length", meaning: "How far this tool's tip is below the reference tool's. Work Z subtracts it." },
  REFMZ: { name: "Setter reference", meaning: "Machine Z where the reference tool touched the tool setter." },
  TOOLMZ: { name: "Tool on setter", meaning: "Machine Z where the current tool touched the tool setter." },
  T0: { name: "Wired probe", meaning: "The wired probe's tool number on the Z1." },
  T9999: { name: "3D probe", meaning: "The wireless 3D probe's tool number on the Z1." },
  WCS: { name: "Work origin", meaning: WORK_ORIGIN_MEANING },
};

const AXIS = /^(X|Y|Z|A|B)$/i;

/**
 * Name and meaning for a code: "G54", "G59.1", "TLO", "G38.2", "M6 T3", "G10 L20 P1", an offset
 * target "G54.Z" / "G54 Z", or a whole line (its first command word wins). Undefined if unknown.
 */
export function codeInfo(code: string): CodeInfo | undefined {
  const c = code.trim().toUpperCase().replace(/\s+/g, " ");
  if (c === "") return undefined;
  const wcs = /^(G5[4-9](?:\.[1-3])?)(?:[ .]([XYZAB]))?$/.exec(c);
  if (wcs && (WORK_ORIGINS as readonly string[]).includes(wcs[1]!)) {
    const w = wcs[1] as WcsName;
    const axis = wcs[2];
    return { name: `${workOriginName(w)}${axis ? ` ${axis}` : ""}`, meaning: WORK_ORIGIN_MEANING };
  }
  const hit = GLOSSARY[c];
  if (hit) return hit;
  const tool = /^M0?6\s*T(-?\d+)$/.exec(c) ?? /^T(-?\d+)\s*M0?6$/.exec(c);
  if (tool) {
    const t = Number(tool[1]);
    const what = t === 0 ? "the wired probe" : t === 9999 ? "the 3D probe" : `T${t}`;
    return { name: `Change to ${what}`, meaning: GLOSSARY["M6"]!.meaning };
  }
  const l = /^G10 L(2|20)\b/.exec(c);
  if (l) return GLOSSARY[`G10 L${l[1]}`];
  const words = c.split(" ");
  const first = words[0]!;
  if (words.length > 1 && !AXIS.test(first)) {
    const two = `${first} ${words[1]}`;
    if (GLOSSARY[two]) return GLOSSARY[two];
    return codeInfo(first);
  }
  const m = /^([GM])0*(\d+(?:\.\d+)?)$/.exec(first);
  if (m) return GLOSSARY[`${m[1]}${m[2]}`];
  return undefined;
}

/** "Work origin 1 Z" for "G54.Z", "Tool length" for "TLO"; the target itself when unknown. */
export function offsetTargetName(target: string): string {
  return codeInfo(target)?.name ?? target;
}

/** The glossary as a short block for the copilot's system prompt. */
export function glossaryPrompt(): string {
  const rows = [`- G54 … G59, G59.1 … G59.3: Work origin 1 … 9. ${WORK_ORIGIN_MEANING}`];
  for (const [code, i] of Object.entries(GLOSSARY)) if (code !== "WCS") rows.push(`- ${code}: ${i.name}. ${i.meaning}`);
  return rows.join("\n");
}
