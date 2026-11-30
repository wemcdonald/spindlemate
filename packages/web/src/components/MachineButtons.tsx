import { useState } from "react";
import { useStore } from "../store.ts";
import { send } from "../ws.ts";
import { RO_TIP } from "../util.ts";

export function MachineButtons() {
  const { readOnly, link } = useStore();
  const [light, setLight] = useState(false);
  const off = readOnly || link !== "open";
  const tip = readOnly ? RO_TIP : undefined;
  return (
    <section className="panel">
      <div className="panel-body btnrow">
        <button disabled={off} title={tip} onClick={() => send({ type: "home" })}>Home</button>
        <button disabled={off} title={tip} onClick={() => send({ type: "unlock" })}>Unlock</button>
        <button disabled={off} title={tip} onClick={() => send({ type: "realtime", action: "hold" })}>Hold</button>
        <button disabled={off} title={tip} onClick={() => send({ type: "realtime", action: "resume" })}>Resume</button>
        <button disabled={off} title={tip} onClick={() => send({ type: "realtime", action: "reset" })}>Reset</button>
        <button
          disabled={off}
          title={tip}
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
