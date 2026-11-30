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
