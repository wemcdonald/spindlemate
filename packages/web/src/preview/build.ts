import { run, toPolyline } from "@mc/gcode";

export interface PreviewData {
  positions: Float32Array;
  kinds: Uint8Array;
  lines: Uint32Array;
}

export function build(text: string): PreviewData {
  return toPolyline(run(text).moves);
}
