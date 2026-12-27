import { api } from "../../api.ts";

/** The server's limit for one message. */
export const MAX_PHOTOS = 10;
/** Longest side sent. The models scale bigger photos down to about this anyway, and it uploads fast over shop Wi-Fi. */
const MAX_SIDE = 1568;

/** A photo waiting in the message box. */
export interface Photo {
  key: string;
  blob: Blob;
  /** object URL for the thumbnail; revoke it when the photo goes */
  url: string;
  /** set once uploaded, so trying again doesn't upload it twice */
  id?: string | undefined;
}

/** Width and height that fit `max` on the longest side; never enlarges. */
export function fitWithin(w: number, h: number, max = MAX_SIDE): { width: number; height: number } {
  const k = Math.min(1, max / Math.max(w, h));
  return { width: Math.max(1, Math.round(w * k)), height: Math.max(1, Math.round(h * k)) };
}

/**
 * The images in a paste. Text copied from a document or a spreadsheet often carries a picture of
 * itself: then the text is what was meant.
 */
export function pastedImages(d: Pick<DataTransfer, "files" | "getData">): File[] {
  if (d.getData("text/plain").trim() !== "") return [];
  return Array.from(d.files).filter((f) => f.type.startsWith("image/"));
}

/**
 * A photo ready to send: turned upright, shrunk, and re-encoded as JPEG. That also makes an iPhone's
 * HEIC readable to every provider and drops the metadata (location).
 */
export async function preparePhoto(file: File): Promise<Photo> {
  const src = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = src;
    await img.decode().catch(() => {
      throw new Error(`This browser can't read ${file.name || "that image"}. Try a JPEG or PNG.`);
    });
    const { width, height } = fitWithin(img.naturalWidth, img.naturalHeight);
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const g = canvas.getContext("2d");
    if (!g) throw new Error("The photo couldn't be read");
    // a see-through PNG would turn black as a JPEG
    g.fillStyle = "#fff";
    g.fillRect(0, 0, width, height);
    g.drawImage(img, 0, 0, width, height);
    const blob = await new Promise<Blob | null>((done) => canvas.toBlob(done, "image/jpeg", 0.85));
    if (!blob) throw new Error("The photo couldn't be read");
    const url = URL.createObjectURL(blob);
    return { key: url, blob, url };
  } finally {
    URL.revokeObjectURL(src);
  }
}

export async function uploadPhoto(p: Photo): Promise<string> {
  return (await api<{ id: string }>("POST", "/api/copilot/images", p.blob)).id;
}

export const photoUrl = (id: string): string => `/api/copilot/images/${encodeURIComponent(id)}`;
