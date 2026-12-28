/**
 * Tells the server while someone is using this browser, so a phone isn't buzzed about what's already
 * on the screen in front of them. Sent on a change and once a minute, since a phone that goes to
 * sleep never says goodbye.
 */
const IDLE_MS = 2 * 60_000;
const REPEAT_MS = 60_000;

export function trackPresence(send: (active: boolean) => void): { resend(): void } {
  let input = Date.now();
  let said: boolean | undefined;
  let saidAt = 0;
  const check = () => {
    const active = document.visibilityState === "visible" && Date.now() - input < IDLE_MS;
    if (active === said && !(active && Date.now() - saidAt >= REPEAT_MS)) return;
    said = active;
    saidAt = Date.now();
    send(active);
  };
  const used = () => {
    input = Date.now();
    if (said !== true) check();
  };
  for (const e of ["pointerdown", "pointermove", "keydown", "wheel", "touchstart"]) document.addEventListener(e, used, { capture: true, passive: true });
  document.addEventListener("visibilitychange", () => (document.visibilityState === "visible" ? used() : check()));
  setInterval(check, 10_000);
  return {
    resend: () => {
      said = undefined;
      check();
    },
  };
}
