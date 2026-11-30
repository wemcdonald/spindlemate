import { useStore } from "../store.ts";
import { send } from "../ws.ts";
import { RO_TIP } from "../util.ts";
import { usePlanActive } from "../plans.ts";

export function StopButton() {
  const { link, readOnly } = useStore();
  const planActive = usePlanActive();
  return (
    <button
      className="stop"
      disabled={link !== "open" || readOnly}
      title={readOnly ? RO_TIP : planActive ? "Feed hold, soft reset, and stop the running plan" : "Feed hold, then soft reset"}
      onClick={() => {
        send({ type: "realtime", action: "hold" });
        send({ type: "realtime", action: "reset" });
        if (planActive) send({ type: "planStop" });
      }}
    >
      STOP
    </button>
  );
}
