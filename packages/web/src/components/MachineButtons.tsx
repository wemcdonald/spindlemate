import { useState } from "react";
import { useStore } from "../store.ts";
import { send } from "../ws.ts";
import { RO_TIP } from "../util.ts";
import { PLAN_RUNNING_TIP } from "../gate.ts";
import { usePlanRunning } from "../plans.ts";

export function MachineButtons() {
  const { readOnly, link } = useStore();
  const [light, setLight] = useState(false);
  const off = readOnly || link !== "open";
  const planRunning = usePlanRunning();
  const tip = readOnly ? RO_TIP : undefined;
  const planTip = readOnly ? RO_TIP : planRunning ? PLAN_RUNNING_TIP : undefined;
  return (
    <section className="panel">
      <div className="panel-body btnrow">
        <button disabled={off || planRunning} title={planTip} onClick={() => send({ type: "home" })}>Home</button>
        <button disabled={off || planRunning} title={planTip} onClick={() => send({ type: "unlock" })}>Unlock</button>
        <button disabled={off} title={tip} onClick={() => send({ type: "realtime", action: "hold" })}>Hold</button>
        <button disabled={off} title={tip} onClick={() => send({ type: "realtime", action: "resume" })}>Resume</button>
        <button disabled={off} title={tip} onClick={() => send({ type: "realtime", action: "reset" })}>Reset</button>
        <button
          disabled={off || planRunning}
          title={planTip}
          className={light ? "active" : ""}
          onClick={() => {
            send({ type: "command", line: light ? "M822" : "M821" });
            setLight(!light);
          }}
        >
          Light {light ? "off" : "on"}
        </button>
      </div>
    </section>
  );
}
