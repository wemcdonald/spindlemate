/**
 * Pure, I/O-free Makera Z1 file-upload state machine (host side).
 *
 * Follows jimmyvegas29/makera-z1-pendant python/z1upload.py (verified against a stock Z1).
 * The MACHINE drives every step after the host's opening B0 + B1:
 *
 *   host -> B0 "upload <path>\n"      (path through escapePath; space -> 0x01)
 *   host -> B1 <md5, 32 lowercase hex ASCII>
 *   M -> B2 (empty)    host -> B2 u32BE packetCount + u16BE packetSize
 *   M -> B3 u32BE seq  host -> B3 u32BE seq + data (<= packetSize; seq starts at 1)   (repeated)
 *   M -> B4 "ok\r\n"   (then 0x90 "Info: upload success: <path>.")  => done
 *   M -> B5 <text>     cancelled/failed. Payload "ok" = md5 already matches => skipped (Carvera notes;
 *                       not exercised by z1upload.py, which treats every B5 as failure)
 *   M -> B6 <text>     resend your last frame
 *   M -> B1            machine did not get the md5: resend it
 *   M -> 0x91          another client is transferring => error
 *   M -> 0x85          load error => error
 *
 * The MD5 is supplied by the caller (hex of the file bytes) so this module stays browser-safe;
 * the server computes it with node:crypto. Z1 files are sent uncompressed (ftype = nc).
 * Inactivity timeouts (machine gives up after 9 s of silence) are the caller's job.
 */
import { FrameType, encodeFrame, type Frame } from "./frame.js";
import { escapePath } from "./status.js";

export const UPLOAD_PACKET_SIZE = 8192;
const MAX_RETRIES = 5;

export interface UploadOptions {
  remotePath: string;
  data: Uint8Array;
  /** lowercase hex MD5 of `data` */
  md5: string;
  packetSize?: number;
}

export interface UploadResult {
  send: Uint8Array[];
  done?: { ok: true; skipped: boolean };
  error?: string;
  progress?: { sent: number; total: number };
}

const enc = new TextEncoder();
const dec = new TextDecoder();

export const cancelFrame = (): Uint8Array => encodeFrame(FrameType.FileCancel);

function text(p: Uint8Array): string {
  return dec.decode(p).replace(/\0/g, "").trim();
}

export class UploadSession {
  readonly remotePath: string;
  readonly packetSize: number;
  readonly packetCount: number;
  private readonly data: Uint8Array;
  private readonly md5: string;
  private lastSent: Uint8Array | undefined;
  private viewSent = false;
  private retries = 0;
  private finished = false;

  constructor(o: UploadOptions) {
    const ps = o.packetSize ?? UPLOAD_PACKET_SIZE;
    if (!Number.isInteger(ps) || ps < 1 || ps > UPLOAD_PACKET_SIZE) throw new Error(`packet size must be 1..${UPLOAD_PACKET_SIZE}`);
    if (!/^[0-9a-f]{32}$/.test(o.md5)) throw new Error("md5 must be 32 lowercase hex chars");
    if (!o.remotePath.startsWith("/sd/")) throw new Error("remote path must start with /sd/");
    this.remotePath = o.remotePath;
    this.data = o.data;
    this.md5 = o.md5;
    this.packetSize = ps;
    this.packetCount = Math.max(1, Math.ceil(o.data.length / ps));
  }

  get isFinished(): boolean {
    return this.finished;
  }

  /** Opening frames: B0 then B1. */
  start(): Uint8Array[] {
    const b0 = encodeFrame(FrameType.FileStart, enc.encode(`upload ${escapePath(this.remotePath)}\n`));
    const b1 = this.md5Frame();
    this.lastSent = b1;
    return [b0, b1];
  }

  /** Frames to resend after the caller's own timeout (stop-and-wait); never a B0. */
  retry(): UploadResult {
    return this.resend("no answer from the machine");
  }

  onFrame(f: Frame): UploadResult {
    if (this.finished) return { send: [] };
    switch (f.type) {
      case FrameType.Busy:
        return this.fail(`another client is transferring a file: ${text(f.payload)}`.trim());
      case FrameType.LoadError:
        return this.fail(text(f.payload) || "machine reported a load error");
      case FrameType.FileCancel: {
        const msg = text(f.payload);
        if (msg.toLowerCase() === "ok") {
          this.finished = true;
          return { send: [], done: { ok: true, skipped: true } };
        }
        return this.fail(msg || "the machine cancelled the upload");
      }
      case FrameType.FileRetry:
        return this.resend(text(f.payload) || "too many retries");
      case FrameType.FileMd5:
        this.retries = 0;
        return this.sendFrame(this.md5Frame());
      case FrameType.FileView: {
        this.retries = 0;
        this.viewSent = true;
        const p = new Uint8Array(6);
        const v = new DataView(p.buffer);
        v.setUint32(0, this.packetCount, false);
        v.setUint16(4, this.packetSize, false);
        return this.sendFrame(encodeFrame(FrameType.FileView, p));
      }
      case FrameType.FileData: {
        this.retries = 0;
        if (f.payload.length < 4) return this.fail("malformed packet request");
        const seq = new DataView(f.payload.buffer, f.payload.byteOffset, 4).getUint32(0, false);
        if (!this.viewSent) return this.fail(`machine asked for packet ${seq} before the file view`);
        if (seq < 1 || seq > this.packetCount) return this.fail(`machine asked for packet ${seq} of ${this.packetCount}`);
        const chunk = this.data.subarray((seq - 1) * this.packetSize, seq * this.packetSize);
        const out = new Uint8Array(4 + chunk.length);
        out.set(f.payload.subarray(0, 4), 0);
        out.set(chunk, 4);
        const r = this.sendFrame(encodeFrame(FrameType.FileData, out));
        r.progress = { sent: Math.min(this.data.length, seq * this.packetSize), total: this.data.length };
        return r;
      }
      case FrameType.FileEnd:
        this.finished = true;
        return { send: [], done: { ok: true, skipped: false } };
      default:
        return { send: [] }; // status, text etc: not ours
    }
  }

  private md5Frame(): Uint8Array {
    return encodeFrame(FrameType.FileMd5, enc.encode(this.md5));
  }

  private sendFrame(fr: Uint8Array): UploadResult {
    this.lastSent = fr;
    return { send: [fr] };
  }

  private resend(msg: string): UploadResult {
    this.retries += 1;
    if (this.retries >= MAX_RETRIES || !this.lastSent) return this.fail(msg);
    return { send: [this.lastSent] };
  }

  private fail(error: string): UploadResult {
    this.finished = true;
    return { send: [], error };
  }
}
