import { valueLabel, type OpRecord, type Process, type Run, type Traveler } from "@spindlemate/protocol";
import { Spark } from "./RequestCard.tsx";
import { fmtDur, fmtTime, num, opDuration } from "./runUtil.ts";
import "./run.css";

function OpBlock({ rec, process }: { rec: OpRecord; process: Process | undefined }) {
  const op = process?.ops.find((o) => o.id === rec.opId);
  const dur = fmtDur(opDuration(rec));
  return (
    <div className={`rn-trav-op ${rec.status}`}>
      <div className="rn-trav-head">
        <b>{op ? `${op.label} · ${op.title}` : rec.opId}</b>
        <span className="rn-lbl">{rec.status.replace("_", " ")}</span>
        <div className="rn-sp" />
        {dur && <span className="mono rn-faint">{dur}</span>}
        {rec.startedAt !== undefined && <span className="mono rn-faint">{fmtTime(rec.startedAt)}</span>}
      </div>

      {rec.measurements.length > 0 && (
        <div className="rn-kv">
          <span className="rn-lbl">feature</span>
          <span className="rn-lbl r">expect</span>
          <span className="rn-lbl r">actual</span>
          {rec.measurements.map((m) => (
            <Row key={m.feature} k={m.feature} e={`${num(m.nominal)} +${num(m.tolPlus)}/-${num(m.tolMinus)}`} a={num(m.value)} ok={m.ok} />
          ))}
        </div>
      )}

      {Object.keys(rec.values).length > 0 && (
        <div className="rn-kv">
          {Object.entries(rec.values).map(([k, v]) => {
            const st = op?.kind === "cut" ? op.stores?.[k] : undefined;
            return <Row key={k} k={valueLabel(op, k)} e={st ? `${k} · ${st.from.replace(".", " ")}` : k} a={num(v)} ok={undefined} />;
          })}
        </div>
      )}

      {rec.gateResults.length > 0 && (
        <div className="rn-kv">
          {rec.gateResults.map((g) => (
            <Row key={g.label} k={g.label} e={g.detail} a={g.ok ? "pass" : "fail"} ok={g.ok} />
          ))}
        </div>
      )}

      {rec.rounds.length > 0 && (
        <div className="rn-rounds">
          <span className="rn-lbl">align rounds</span>
          <Spark values={rec.rounds.map((r) => r.magnitude)} w={160} />
          <ol className="mono">
            {rec.rounds.map((r, i) => (
              <li key={r.ts}>
                r{i + 1} · e {num(r.magnitude, 3)}
                {r.angleDeg !== undefined ? ` @ ${num(r.angleDeg, 0)}°` : ""} <span className="rn-faint">{r.instruction}</span>
              </li>
            ))}
          </ol>
        </div>
      )}

      {rec.offsetChanges.length > 0 && (
        <div className="rn-line">
          <span className="rn-lbl">offset changes</span> <span className="mono">{rec.offsetChanges.join(", ")}</span>
        </div>
      )}

      {rec.ran && (
        <div className="rn-line">
          <span className="rn-lbl">file ran</span> <span className="mono">{rec.ran.path}</span>
          <div className="mono rn-faint">
            md5 {rec.ran.md5}
            {rec.ran.commit ? ` · commit ${rec.ran.commit.slice(0, 8)}` : ""}
          </div>
        </div>
      )}

      {rec.note && <div className="rn-note-inline">{rec.note}</div>}
    </div>
  );
}

function Row({ k, e, a, ok }: { k: string; e: string; a: string; ok: boolean | undefined }) {
  return (
    <>
      <span className="k">{k}</span>
      <span className="e">{e}</span>
      <span className={`a${ok === true ? " ok" : ok === false ? " warn" : ""}`}>{a}</span>
    </>
  );
}

export function TravelerView({ run, piece, process }: { run: Run; piece: Traveler; process: Process | undefined }) {
  return (
    <div className="rn-traveler">
      <div className="rn-h2">
        <h3>Traveler · piece #{piece.pieceNo}</h3>
        <div className="rn-sp" />
        <span className="rn-lbl">{piece.label ?? piece.status.replace("_", " ")}</span>
      </div>
      {piece.ops.length === 0 && <div className="rn-empty">Nothing recorded yet for this piece.</div>}
      {piece.ops.map((rec) => (
        <OpBlock key={rec.opId} rec={rec} process={process} />
      ))}
      {piece.notes.length > 0 && (
        <div className="rn-notes">
          <span className="rn-lbl">notes</span>
          {piece.notes.map((n, i) => (
            <p key={i}>{n}</p>
          ))}
        </div>
      )}
      <div className="rn-faint rn-run-ref mono">{run.id}</div>
    </div>
  );
}
