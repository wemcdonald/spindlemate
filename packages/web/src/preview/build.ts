import { run, toPolyline } from "@mc/gcode";

export interface PreviewData {
  positions: Float32Array;
  kinds: Uint8Array;
  lines: Uint32Array;
  /** work A per segment endpoint for rotary files (see @mc/gcode Polyline) */
  angles: Float32Array | undefined;
}

export function build(text: string): PreviewData {
  return toPolyline(run(text).moves);
}
