/**
 * Graceful shutdown for a server run by a service manager (launchd, systemd) or by hand.
 *
 * A stop signal while work is in flight waits for it to finish first: a plan step running, a file
 * uploading to the machine, a copilot turn. A job the machine plays from its SD card is not waited
 * for: the machine keeps cutting while the server is down, and a restarted server adopts it.
 * The wait is capped (`maxMs`), and a second signal stops at once.
 */
export interface QuietOptions {
  /** What is still in flight, in words; empty when it is safe to stop. */
  busy: () => string[];
  maxMs: number;
  pollMs?: number;
  log: (msg: string) => void;
  /** Resolves when the wait should end early (a second signal). */
  force?: Promise<void>;
}

/** Resolves "quiet" when nothing is busy, "timeout" after maxMs, "forced" on `force`. */
export async function waitForQuiet(o: QuietOptions): Promise<"quiet" | "timeout" | "forced"> {
  let reasons = o.busy();
  if (reasons.length === 0) return "quiet";
  const deadline = Date.now() + o.maxMs;
  let last = reasons.join("; ");
  o.log(`Waiting to stop until this finishes: ${last}. Stop again to stop now.`);
  let forced = false;
  void o.force?.then(() => (forced = true));
  for (;;) {
    await new Promise((r) => setTimeout(r, o.pollMs ?? 500));
    if (forced) return "forced";
    reasons = o.busy();
    if (reasons.length === 0) return "quiet";
    if (Date.now() >= deadline) {
      o.log(`Stopping anyway after ${Math.round(o.maxMs / 1000)} s: ${reasons.join("; ")}`);
      return "timeout";
    }
    const now = reasons.join("; ");
    if (now !== last) o.log(`Still waiting: ${now}`);
    last = now;
  }
}
