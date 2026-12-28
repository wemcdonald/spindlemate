/**
 * When each work origin axis was last set, from the event log's `offset.change` entries (written
 * whenever an offsets read shows a change, whoever caused it: a button, a plan, Studio, the pendant).
 *
 * An axis counts as set when its offset changed, or when the change came from a `G10 L20` command
 * naming that axis: zeroing X and Y at a spot where X was already zero changes only Y, but Will set both.
 */
import type { OriginAxis, WcsSlot } from "@spindlemate/protocol";
import type { Store } from "../store.js";

const WCS_TARGET = /^(G5[4-9])\.([XYZ])$/;

interface SetEvent {
  ts: number;
  wcs: string;
  axis: OriginAxis;
}

export class OriginLog {
  private lastId = 0;
  private events: SetEvent[] = [];

  constructor(private readonly store: Store) {}

  private pull(): void {
    const rows = this.store.db.prepare("SELECT id, ts, payload FROM events WHERE type = 'offset.change' AND id > ? ORDER BY id").all(this.lastId) as { id: number; ts: number; payload: string }[];
    for (const r of rows) {
      this.lastId = r.id;
      let p: { diffs?: { target?: string }[]; cause?: { kind?: string; line?: string } };
      try {
        p = JSON.parse(r.payload) as typeof p;
      } catch {
        continue;
      }
      const seen = new Set<string>();
      let wcs: string | undefined;
      for (const d of p.diffs ?? []) {
        const m = WCS_TARGET.exec(d.target ?? "");
        if (!m) continue;
        wcs = m[1]!;
        seen.add(`${m[1]}.${m[2]!.toLowerCase()}`);
      }
      // a G10 L20 that named an axis whose value didn't change (already zero there) still set it
      const line = p.cause?.kind === "command" ? (p.cause.line ?? "") : "";
      if (wcs && /G10\s*L20/i.test(line)) for (const a of line.toUpperCase().match(/[XYZ](?=\s*[-+]?\d)/g) ?? []) seen.add(`${wcs}.${a.toLowerCase()}`);
      for (const k of seen) {
        const [w, a] = k.split(".") as [string, OriginAxis];
        this.events.push({ ts: r.ts, wcs: w, axis: a });
      }
    }
  }

  /** The axes of `wcs` set at or after `since` (ms). */
  setSince(wcs: WcsSlot, since: number): Set<OriginAxis> {
    this.pull();
    const out = new Set<OriginAxis>();
    for (const e of this.events) if (e.wcs === wcs && e.ts >= since) out.add(e.axis);
    return out;
  }

  /** When each axis of `wcs` was last set (undefined: no record). */
  lastSet(wcs: WcsSlot): Record<OriginAxis, number | undefined> {
    this.pull();
    const out: Record<OriginAxis, number | undefined> = { x: undefined, y: undefined, z: undefined };
    for (const e of this.events) if (e.wcs === wcs && (out[e.axis] ?? 0) < e.ts) out[e.axis] = e.ts;
    return out;
  }
}
