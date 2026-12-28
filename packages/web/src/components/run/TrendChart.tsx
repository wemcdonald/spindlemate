import { useState } from "react";
import type { Run } from "@spindlemate/protocol";
import { num, runTrends } from "./runUtil.ts";
import "./run.css";

/** One chart per measured feature across pieces, with the tolerance band. Inline SVG. */
export function TrendChart({ run }: { run: Run }) {
  const trends = runTrends(run);
  const [sel, setSel] = useState<string | undefined>(undefined);
  const t = trends.find((x) => x.feature === sel) ?? trends[trends.length - 1];
  if (!t) return null;

  const W = 400;
  const H = 150;
  const padL = 8;
  const padR = 44;
  const lo = t.nominal - t.tolMinus;
  const hi = t.nominal + t.tolPlus;
  const vals = t.points.map((p) => p.value);
  const span = Math.max(hi - lo, 1e-6);
  const min = Math.min(lo - span * 1.2, ...vals) - span * 0.1;
  const max = Math.max(hi + span * 1.2, ...vals) + span * 0.1;
  const y = (v: number) => 14 + (1 - (v - min) / (max - min)) * (H - 40);
  const n = Math.max(run.quantity, 2);
  const x = (piece: number) => padL + ((piece - 0.5) / n) * (W - padL - padR);
  const line = t.points.map((p) => `${x(p.piece)},${y(p.value)}`).join(" ");
  const nextPiece = run.cursor?.piece;
  const hasNext = nextPiece !== undefined && !t.points.some((p) => p.piece === nextPiece);

  return (
    <div className="rn-trend">
      <div className="rn-h2">
        <h3>{t.feature}</h3>
        <span className="rn-lbl">
          expect {num(t.nominal)} {t.tolPlus === t.tolMinus ? `± ${num(t.tolPlus)}` : `+${num(t.tolPlus)} / -${num(t.tolMinus)}`}
        </span>
        <div className="rn-sp" />
        {trends.length > 1 && (
          <select className="rn-in" value={t.feature} onChange={(e) => setSel(e.target.value)}>
            {trends.map((x) => (
              <option key={x.feature} value={x.feature}>
                {x.feature}
              </option>
            ))}
          </select>
        )}
      </div>
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`Trend of ${t.feature} across pieces`}>
        <rect x={padL} y={y(hi)} width={W - padL - padR} height={Math.max(y(lo) - y(hi), 1)} fill="var(--ok-soft)" />
        <line x1={padL} x2={W - padR} y1={y(t.nominal)} y2={y(t.nominal)} stroke="var(--ok)" strokeDasharray="3 3" strokeWidth="1" />
        {t.points.length > 1 && <polyline points={line} fill="none" stroke="var(--text)" strokeWidth="1.6" />}
        {t.points.map((p) => (
          <circle key={p.piece} cx={x(p.piece)} cy={y(p.value)} r="4" fill={p.ok ? "var(--ok)" : "var(--warn)"} />
        ))}
        {hasNext && nextPiece !== undefined && (
          <circle cx={x(nextPiece)} cy={y(t.nominal)} r="4" fill="none" stroke="var(--faint)" strokeDasharray="2 2" />
        )}
        <g fontFamily="var(--mono)" fontSize="10" fill="var(--faint)">
          {Array.from({ length: run.quantity }, (_, i) => (
            <text key={i} x={x(i + 1) - 6} y={H - 6}>
              #{i + 1}
            </text>
          ))}
          <text x={W - padR + 6} y={y(hi) + 3}>
            {num(hi, 2)}
          </text>
          <text x={W - padR + 6} y={y(lo) + 3}>
            {num(lo, 2)}
          </text>
        </g>
      </svg>
    </div>
  );
}
