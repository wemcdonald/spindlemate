/**
 * Makera frame codec (Z1 ESP32 mainboard protocol, TCP 2222).
 *
 *   0x86 0x68 | len u16BE | type u8 | payload | crc16 u16BE | 0x55 0xAA
 *
 * `len` counts type + payload + crc (so payload length = len - 3).
 * CRC is CRC-16/XMODEM (poly 0x1021, init 0) over len, type and payload.
 */

export const FrameType = {
  /** host -> machine: single realtime byte (`?`, `!`, `~`, 0x18, 0x19, 0x1A) */
  Realtime: 0xa1,
  /** host -> machine: one command line, no trailing newline */
  Command: 0xa2,
  FileStart: 0xb0,
  FileMd5: 0xb1,
  FileView: 0xb2,
  FileData: 0xb3,
  FileEnd: 0xb4,
  FileCancel: 0xb5,
  FileRetry: 0xb6,
  /** machine -> host */
  Version: 0x71,
  Status: 0x81,
  Diagnose: 0x82,
  LoadInfo: 0x83,
  LoadFinish: 0x84,
  LoadError: 0x85,
  Text: 0x90,
  Busy: 0x91,
} as const;
export type FrameTypeName = keyof typeof FrameType;

export interface Frame {
  type: number;
  payload: Uint8Array;
}

const HEADER0 = 0x86;
const HEADER1 = 0x68;
const TRAILER0 = 0x55;
const TRAILER1 = 0xaa;
/** Firmware limit is 8200 data bytes; leave headroom. */
export const MAX_FRAME_LEN = 8200 + 3;

export function crc16Xmodem(bytes: Uint8Array, start = 0, end = bytes.length): number {
  let crc = 0;
  for (let i = start; i < end; i++) {
    crc ^= (bytes[i] as number) << 8;
    for (let b = 0; b < 8; b++) {
      crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc;
}

export function encodeFrame(type: number, payload: Uint8Array = new Uint8Array()): Uint8Array {
  const len = payload.length + 3;
  const out = new Uint8Array(len + 6);
  out[0] = HEADER0;
  out[1] = HEADER1;
  out[2] = (len >> 8) & 0xff;
  out[3] = len & 0xff;
  out[4] = type;
  out.set(payload, 5);
  const crc = crc16Xmodem(out, 2, 5 + payload.length);
  out[5 + payload.length] = (crc >> 8) & 0xff;
  out[6 + payload.length] = crc & 0xff;
  out[7 + payload.length] = TRAILER0;
  out[8 + payload.length] = TRAILER1;
  return out;
}

const enc = new TextEncoder();
export const realtimeFrame = (byte: number): Uint8Array => encodeFrame(FrameType.Realtime, Uint8Array.of(byte));
export const commandFrame = (line: string): Uint8Array => encodeFrame(FrameType.Command, enc.encode(line));

export interface DecoderStats {
  crcErrors: number;
  resyncBytes: number;
}

/**
 * Streaming decoder. Push arbitrary chunks; returns complete, valid frames.
 * Garbage and corrupt frames are skipped by resyncing on the next header.
 */
export class FrameDecoder {
  private buf: Uint8Array = new Uint8Array(0);
  readonly stats: DecoderStats = { crcErrors: 0, resyncBytes: 0 };

  push(chunk: Uint8Array): Frame[] {
    const merged = new Uint8Array(this.buf.length + chunk.length);
    merged.set(this.buf, 0);
    merged.set(chunk, this.buf.length);
    this.buf = merged;
    const frames: Frame[] = [];
    let i = 0;
    for (;;) {
      const h = this.findHeader(i);
      if (h < 0) {
        // keep a trailing 0x86 in case the header straddles chunks
        const keepFrom = this.buf.length > 0 && this.buf[this.buf.length - 1] === HEADER0 ? this.buf.length - 1 : this.buf.length;
        this.stats.resyncBytes += keepFrom - i;
        i = keepFrom;
        break;
      }
      this.stats.resyncBytes += h - i;
      i = h;
      if (this.buf.length - i < 4) break;
      const len = ((this.buf[i + 2] as number) << 8) | (this.buf[i + 3] as number);
      if (len < 3 || len > MAX_FRAME_LEN) {
        i += 1; // bogus length; skip this header
        continue;
      }
      const total = len + 6;
      if (this.buf.length - i < total) break;
      const crcAt = i + 4 + len - 2;
      const gotCrc = ((this.buf[crcAt] as number) << 8) | (this.buf[crcAt + 1] as number);
      const okTrailer = this.buf[i + total - 2] === TRAILER0 && this.buf[i + total - 1] === TRAILER1;
      if (!okTrailer || gotCrc !== crc16Xmodem(this.buf, i + 2, crcAt)) {
        this.stats.crcErrors += 1;
        i += 1;
        continue;
      }
      frames.push({ type: this.buf[i + 4] as number, payload: this.buf.slice(i + 5, crcAt) });
      i += total;
    }
    this.buf = this.buf.slice(i);
    return frames;
  }

  private findHeader(from: number): number {
    for (let j = from; j < this.buf.length - 1; j++) {
      if (this.buf[j] === HEADER0 && this.buf[j + 1] === HEADER1) return j;
    }
    return -1;
  }
}
