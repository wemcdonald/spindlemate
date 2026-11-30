import { useStore } from "../store.ts";
import { send } from "../ws.ts";
import { RO_TIP } from "../util.ts";

export function StopButton() {
  const { link, readOnly } = useStore();
  return (
    <button
      className="stop"
      disabled={link !== "open" || readOnly}
      title={readOnly ? RO_TIP : "Feed hold, then soft reset"}
      onClick={() => {
        send({ type: "realtime", action: "hold" });
        send({ type: "realtime", action: "reset" });
      }}
    >
      STOP
    </button>
  );
}
