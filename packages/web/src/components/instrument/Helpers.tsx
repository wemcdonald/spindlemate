import { useEffect, useState } from "react";
import { ACCESSORY_HELP, ACCESSORY_LABEL, CLEAN_BED_NOW, accessoryCommand, accessoryState, type AccessoryKey, type AccessoryState } from "@spindlemate/protocol";
import { useShallow } from "zustand/react/shallow";
import { useCommandBlock, useMotionBlock } from "../../live.ts";
import { useStore } from "../../store.ts";
import { send } from "../../ws.ts";

/** The helpers' state from status / diagnose, with a click showing at once until the next report. */
function useHelpers(): { state: AccessoryState; toggle(k: AccessoryKey): void } {
  const live = useStore(useShallow((s) => accessoryState(s.status, s.diagnose)));
  const [local, setLocal] = useState<Partial<Record<AccessoryKey, boolean>>>({});
  useEffect(() => setLocal({}), [live.suction, live.autoVacuum, live.autoBlow, live.autoBedClean, live.probeLaser]);
  // Suction and the probe laser are only in diagnose, which arrives on request.
  const link = useStore((s) => s.link);
  useEffect(() => {
    if (link === "open") send({ type: "diagnose" });
  }, [link]);
  const state = { ...live, ...local };
  return {
    state,
    toggle(k) {
      const on = state[k] !== true;
      send({ type: "command", line: accessoryCommand(k, on) });
      if (k === "suction" || k === "probeLaser") send({ type: "diagnose" });
      setLocal((l) => ({ ...l, [k]: on }));
    },
  };
}

function Toggle({ k, state, toggle, label }: { k: AccessoryKey; state: AccessoryState; toggle: (k: AccessoryKey) => void; label?: string | undefined }) {
  const cmd = useCommandBlock();
  const on = state[k];
  return (
    <button
      className={on ? "on" : ""}
      aria-pressed={on === true}
      disabled={cmd !== undefined}
      title={cmd ?? `${ACCESSORY_HELP[k]}. Now ${on === undefined ? "unknown" : on ? "on" : "off"}.`}
      onClick={() => toggle(k)}
    >
      {label ?? ACCESSORY_LABEL[k]}
    </button>
  );
}

const ALL: AccessoryKey[] = ["suction", "autoVacuum", "autoBlow", "autoBedClean", "probeLaser"];
const JOB: AccessoryKey[] = ["autoVacuum", "autoBlow", "autoBedClean"];
const SHORT: Partial<Record<AccessoryKey, string>> = { autoVacuum: "Vacuum", autoBlow: "Blow", autoBedClean: "Bed clean" };

/**
 * Dust, air and the probe laser (instrument panel). Suction and the laser switch now; the auto modes
 * are firmware flags for every job until turned off (Studio's Auto Vacuum / Auto Blow / Auto Bed Clean).
 */
export function Helpers() {
  const motion = useMotionBlock();
  const h = useHelpers();
  const [asking, setAsking] = useState(false);
  return (
    <section className="sec">
      <div className="sec-h">
        <span className="lbl" title="Auto modes stay on for every job until turned off">
          Dust &amp; air
        </span>
      </div>
      <div className="helpers">
        {ALL.map((k) => (
          <Toggle key={k} k={k} {...h} />
        ))}
        {asking ? (
          <span className="confirm">
            <button
              className="solid"
              title="Raise Z to the top, then sweep the bed (G53 G0 Z-1, M486.1)"
              onClick={() => {
                setAsking(false);
                for (const line of CLEAN_BED_NOW) send({ type: "command", line });
              }}
            >
              Clean
            </button>
            <button onClick={() => setAsking(false)}>No</button>
          </span>
        ) : (
          <button disabled={motion !== undefined} title={motion ?? "Clean the bed now: Z to the top, then the head sweeps the bed with suction on (asks to confirm)"} onClick={() => setAsking(true)}>
            Clean bed…
          </button>
        )}
      </div>
    </section>
  );
}

/** The job's auto modes, next to Run: what the firmware will do during and after this job. */
export function JobModes() {
  const h = useHelpers();
  return (
    <span className="helpers job-modes" role="group" aria-label="Auto modes for the job">
      <small className="dim">Auto</small>
      {JOB.map((k) => (
        <Toggle key={k} k={k} {...h} label={SHORT[k]} />
      ))}
    </span>
  );
}
