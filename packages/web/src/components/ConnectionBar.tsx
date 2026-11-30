import { useStore } from "../store.ts";
import { send } from "../ws.ts";
import { RO_TIP } from "../util.ts";
import { StopButton } from "./StopButton.tsx";

export function ConnectionBar() {
  const { link, connection, identity, readOnly } = useStore();
  const label = link === "open" ? connection : link === "connecting" ? "connecting" : "server disconnected";
  const cls = link === "open" ? connection : "disconnected";
  return (
    <header className="connbar">
      <span className={`chip conn-${cls}`}>{label}</span>
      {readOnly && <span className="chip readonly" title={RO_TIP}>READ-ONLY</span>}
      <span className="ident">
        {identity ? (
          <>
            <strong>{identity.name ?? identity.host}</strong>{" "}
            <span className="dim">
              {[identity.model, identity.serial, identity.firmware && `fw ${identity.firmware}`].filter(Boolean).join(" · ")}
            </span>
          </>
        ) : (
          <span className="dim">no machine</span>
        )}
      </span>
      <span className="spacer" />
      <button disabled={link !== "open" || readOnly} title={readOnly ? RO_TIP : undefined} onClick={() => send({ type: "release" })}>
        Release
      </button>
      <button disabled={link !== "open" || readOnly} title={readOnly ? RO_TIP : undefined} onClick={() => send({ type: "reconnect" })}>
        Reconnect
      </button>
      <StopButton />
    </header>
  );
}
