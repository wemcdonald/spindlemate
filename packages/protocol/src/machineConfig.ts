/**
 * The Z1's own settings in /sd/config.txt, read with `config-get sd <key>` and written with
 * `config-set sd <key> <value>`. Only keys listed here can be written from the controller.
 */

/** The camera's live video size (the ESP32 mainboard reads it from config.txt). */
export const CAMERA_STREAM_KEY = "mainboard.video_stream_framesize";

/** Frame-size codes the Z1 camera understands, with their sizes. */
export const CAMERA_FRAMESIZES: readonly { code: number; size: string; name: string }[] = [
  { code: 6, size: "320×240", name: "QVGA" },
  { code: 8, size: "400×296", name: "CIF" },
  { code: 9, size: "480×320", name: "HVGA" },
  { code: 10, size: "640×480", name: "VGA" },
  { code: 11, size: "800×600", name: "SVGA" },
  { code: 12, size: "1024×768", name: "XGA" },
  { code: 13, size: "1280×720", name: "HD" },
  { code: 14, size: "1280×1024", name: "SXGA" },
  { code: 15, size: "1600×1200", name: "UXGA" },
  { code: 16, size: "1920×1080", name: "FHD" },
  { code: 19, size: "2048×1536", name: "QXGA" },
  { code: 24, size: "2592×1944", name: "5 MP" },
];

/** The stream sizes offered in Settings → Camera. 11 is the Z1's default. */
export const CAMERA_STREAM_CHOICES: readonly number[] = [10, 11, 12, 13];
export const CAMERA_STREAM_DEFAULT = 11;

export function framesizeLabel(code: number): string {
  const f = CAMERA_FRAMESIZES.find((x) => x.code === code);
  return f ? `${f.size} (${f.name})` : `code ${code}`;
}

/** `GET /api/machine-config?key=…`: each key's value in config.txt, null when the key isn't there. */
export interface MachineConfigValues {
  values: { key: string; value: string | null }[];
}

/** `PUT /api/machine-config` body. */
export interface MachineConfigWrite {
  key: string;
  value: string;
}

/** `PUT /api/machine-config` reply. */
export interface MachineConfigChange {
  key: string;
  before: string | null;
  after: string;
  /** false when the value was already set (nothing written, no backup). */
  changed: boolean;
  /** Where the copy of config.txt taken before the write was saved (server side). */
  backup: string | undefined;
}
