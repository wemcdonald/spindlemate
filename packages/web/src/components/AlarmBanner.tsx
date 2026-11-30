import { RECOVERY_TEXT, alarmInfo } from "@mc/protocol";
import { useStore } from "../store.ts";
import { send } from "../ws.ts";
import { RO_TIP } from "../util.ts";

export function AlarmBanner() {
  const { status, readOnly } = useStore();
  if (!status) return null;
  const alarm = status.state === "Alarm";
  if (!alarm && status.haltReason === undefined) return null;
  const info = status.haltReason !== undefined ? alarmInfo(status.haltReason) : undefined;
  return (
    <div className="alarm" role="alert">
      <div>
        <strong>{alarm ? "ALARM" : "HALTED"}</strong>
        {info ? (
          <>
            {" "}#{info.code}: {info.meaning}
            <div className="dim">{RECOVERY_TEXT[info.recovery]}</div>
          </>
        ) : (
          <div className="dim">Alarm state without a reason code. Try Unlock or Reset.</div>
        )}
      </div>
      {(info?.recovery === "unlock" || !info) && (
        <button disabled={readOnly} title={readOnly ? RO_TIP : undefined} onClick={() => send({ type: "unlock" })}>
          Unlock
        </button>
      )}
    </div>
  );
}
