import { useEffect, useRef, useState } from "react";
import { isJobActive } from "../../gate.ts";
import { useCommandBlock, useMotionBlock } from "../../live.ts";
import { useStore } from "../../store.ts";
import { PROBE_3D, ToolName, WIRED_PROBE, activeTool, changeBlock, changeExplain, isValidTool, quickPicks, toolActionBlock, toolName, waitingFor } from "../../tools.ts";
import { send } from "../../ws.ts";
import { loadedFile } from "../job/jobInfo.ts";
import { Popover } from "../shell/Popover.tsx";
import { Code } from "../shell/Code.tsx";

function pickLabel(t: number): string {
  if (t === WIRED_PROBE) return "Wired probe";
  if (t === PROBE_3D) return "3D probe";
  return `T${t}`;
}

/**
 * The Tool meter in the Instrument pane, and the menu it opens: change tools (wired probe, 3D
 * probe, the loaded file's tools, or any number), measure the tool in the spindle again, and
 * Continue while the machine waits at a tool change.
 */
export function ToolMeter() {
  const st = useStore((s) => s.status);
  const toolState = useStore((s) => s.toolState);
  const tool = activeTool(st, toolState?.tool);
  const tlo = st?.tool?.tlo ?? toolState?.tlo;
  const waiting = st?.state === "Tool";
  const target = waitingFor(st);
  const [open, setOpen] = useState(false);
  const btn = useRef<HTMLButtonElement>(null);
  return (
    <>
      <button
        ref={btn}
        className={`meter meter-btn ${waiting ? "wait" : ""}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`Tool: ${toolName(tool)}${waiting ? ", waiting for a tool change" : ""}. Change, measure or continue`}
        title={toolState ? `Change or measure the tool. Setter reference (REFMZ) ${toolState.refMz ?? "?"} · tool on setter (TOOLMZ) ${toolState.toolMz ?? "?"}` : "Change or measure the tool"}
        onClick={() => setOpen(!open)}
      >
        <div className="lbl">
          Tool <span className="caret" aria-hidden="true">▾</span>
        </div>
        <div className="v">
          {waiting ? `→ ${target === undefined ? "?" : `T${target}`}` : tool === undefined ? "---" : tool < 0 ? "none" : `T${tool}`}
          <small> {!waiting && tlo !== undefined ? tlo.toFixed(3) : ""}</small>
        </div>
      </button>
      <Popover anchor={btn} open={open} onClose={() => setOpen(false)} label="Tool" className="toolpop" align="start" arrow>
        <ToolPanel />
      </Popover>
    </>
  );
}

function ToolPanel() {
  const st = useStore((s) => s.status);
  const toolState = useStore((s) => s.toolState);
  const homed = useStore((s) => s.homed);
  const job = useStore((s) => s.job);
  const previewId = useStore((s) => s.previewId);
  const library = useStore((s) => s.library);
  const motion = useMotionBlock();
  const cmd = useCommandBlock();
  const tool = activeTool(st, toolState?.tool);
  const tlo = st?.tool?.tlo ?? toolState?.tlo;
  const target = waitingFor(st);
  const fileTools = loadedFile(job, previewId, library)?.file?.stats?.tools ?? [];
  const picks = quickPicks(fileTools);
  const [sel, setSel] = useState<number | undefined>(undefined);
  const [num, setNum] = useState("");
  const blockIn = { status: st, homed, jobActive: isJobActive(job.phase), motionBlock: motion };
  // a tool change started: drop the half-made choice
  useEffect(() => {
    if (st?.state === "Tool") setSel(undefined);
  }, [st?.state]);

  const head = (
    <div className="tp-h">
      <span className="lbl">In the spindle</span>
      <b>{tool === undefined ? "Unknown" : ToolName(tool)}</b>
      {tlo !== undefined && tool !== undefined && tool >= 0 && (
        <small>
          tool length <span className="mono">{tlo.toFixed(3)}</span>
          <Code c="TLO" />
        </small>
      )}
    </div>
  );

  if (st?.state === "Tool") {
    return (
      <div className="tp">
        {head}
        <div className="tp-wait" role="status">
          <b>The machine is waiting for {target !== undefined ? toolName(target) : "a tool"}.</b>
          <p>Put it in the spindle, then press Continue. The machine measures it on the tool setter and carries on. The button on the front of the machine does the same.</p>
          <button className="primary" disabled={cmd !== undefined} title={cmd ?? "Tool is in: measure it and carry on (M490.2)"} onClick={() => send({ type: "toolContinue" })}>
            Continue
          </button>
        </div>
      </div>
    );
  }

  const general = toolActionBlock(blockIn);
  const block = sel !== undefined ? changeBlock(sel, tool, blockIn) : undefined;
  const noTool = tool === undefined || tool < 0 ? "No tool is registered: change to a tool first" : undefined;
  const measureBlock = general ?? noTool;
  const typed = num.trim() === "" ? undefined : Number(num.replace(/^t/i, ""));
  return (
    <div className="tp">
      {head}
      {general && <p className="tp-block">{general}</p>}
      <div className="tp-sec" role="group" aria-label="Change to">
        <span className="lbl">Change to</span>
        <div className="tp-picks">
          {picks.map((t) => (
            <button
              key={t}
              className={`small ${sel === t ? "on" : ""}`}
              aria-pressed={sel === t}
              disabled={t === tool}
              title={t === tool ? "Already in the spindle" : t === WIRED_PROBE ? "Wired probe, T0" : t === PROBE_3D ? "3D (wireless) probe, T9999" : fileTools.includes(t) ? "Used by the loaded file" : undefined}
              onClick={() => {
                setSel(sel === t ? undefined : t);
                setNum("");
              }}
            >
              {pickLabel(t)}
              {fileTools.includes(t) && <small className="faint"> file</small>}
            </button>
          ))}
          <label className="tp-num">
            <span aria-hidden="true">T</span>
            <input
              inputMode="numeric"
              aria-label="Other tool number"
              placeholder="#"
              value={num}
              onChange={(e) => {
                const v = e.target.value;
                setNum(v);
                const n = Number(v.replace(/^t/i, ""));
                setSel(v.trim() !== "" && isValidTool(n) ? n : undefined);
              }}
            />
          </label>
        </div>
        {typed !== undefined && !isValidTool(typed) && <p className="tp-block">Tool must be T0 (wired probe), T1 to T99, or T9999 (3D probe).</p>}
        {sel !== undefined && (
          <div className="tp-confirm">
            <p>{changeExplain(sel)}</p>
            {block && block !== general && <p className="tp-block">{block}</p>}
            <div className="btnrow">
              <button className="primary" disabled={block !== undefined} title={block ?? `M6 T${sel}`} onClick={() => send({ type: "toolChange", tool: sel })}>
                Change to {toolName(sel)}
              </button>
              <button className="ghost" onClick={() => { setSel(undefined); setNum(""); }}>
                Cancel
              </button>
            </div>
          </div>
        )}
      </div>
      <div className="menu-sep" />
      <div className="tp-sec">
        <button className="tp-measure" disabled={measureBlock !== undefined} title={measureBlock ?? "M491"} onClick={() => send({ type: "toolMeasure" })}>
          <b>Measure {tool !== undefined && tool >= 0 ? toolName(tool) : "the tool"} again</b>
          <small>Lowers it onto the tool setter and updates its tool length (TLO).</small>
        </button>
        {!general && noTool && <p className="tp-block">{noTool}</p>}
      </div>
    </div>
  );
}
