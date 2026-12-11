export type NoticeLevel = "info" | "success" | "warning" | "error";

/**
 * The toast events a service emits. `notify` reports something; when it describes a condition that
 * can clear (a failed step, a paused plan, an unmeasured tool), it carries a topic, and `resolved`
 * with that topic later takes the toast down: the condition went away, or Will moved past it.
 */
export interface NoticeEvents {
  notify: [NoticeLevel, string, string | undefined, (string | undefined)?];
  resolved: [string];
}

/** The topics a service reported and hasn't resolved yet, so it only sends `resolved` for those. */
export class OpenTopics {
  private open = new Set<string>();
  constructor(private readonly onResolved: (topic: string) => void) {}

  opened(topic: string): void {
    this.open.add(topic);
  }

  resolve(topic: string): void {
    if (this.open.delete(topic)) this.onResolved(topic);
  }

  resolveWhere(pred: (topic: string) => boolean): void {
    for (const t of [...this.open]) if (pred(t)) this.resolve(t);
  }
}
