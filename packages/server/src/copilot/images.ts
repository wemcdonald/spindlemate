/** Photos in copilot messages: the formats every provider takes, checked by content, not by name. */

export type ImageType = "image/jpeg" | "image/png" | "image/gif" | "image/webp";

/** One photo as the providers take it. */
export interface ImageInput {
  mediaType: ImageType;
  /** base64, no data: prefix */
  data: string;
}

/** The web app shrinks photos before it sends them (well under 1 MB); Anthropic refuses over 5 MB of base64. */
export const MAX_IMAGE_BYTES = 3_500_000;
export const MAX_IMAGES_PER_MESSAGE = 10;

/** The image type from the file's first bytes; undefined for anything else. */
export function sniffImage(b: Uint8Array): ImageType | undefined {
  const ascii = (from: number, to: number) => String.fromCharCode(...b.subarray(from, to));
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b[0] === 0x89 && ascii(1, 4) === "PNG") return "image/png";
  if (ascii(0, 4) === "GIF8") return "image/gif";
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "image/webp";
  return undefined;
}

export const dataUrl = (i: ImageInput): string => `data:${i.mediaType};base64,${i.data}`;
