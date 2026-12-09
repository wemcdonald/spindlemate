export const RO_TIP = "Server is in read-only mode";

export function fmt3(n: number | undefined): string {
  return n === undefined || Number.isNaN(n) ? "---" : n.toFixed(3);
}

export function hms(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  return `${h}:${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
}

export function fmtSize(n: number): string {
  return n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`;
}

/** h:mm */
export function hm(sec: number): string {
  const m = Math.round(Math.max(0, sec) / 60);
  return `${Math.floor(m / 60)}:${String(m % 60).padStart(2, "0")}`;
}

/** Flip the sign of a typed number ("12" ⇄ "-12", "+3" → "-3", "" → "-"). Phone decimal keypads have no minus key. */
export function flipSign(text: string): string {
  const t = text.trim();
  if (t.startsWith("-") || t.startsWith("−")) return t.slice(1);
  if (t.startsWith("+")) return `-${t.slice(1)}`;
  return `-${t}`;
}
