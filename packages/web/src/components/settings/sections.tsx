import { SignedInput } from "../SignedInput.tsx";
import { useEffect, useState, type ReactNode } from "react";
import {
  CAMERA_STREAM_CHOICES,
  CAMERA_STREAM_DEFAULT,
  CAMERA_STREAM_KEY,
  framesizeLabel,
  type ApprovalMode,
  type ConfirmCategory,
  type MachineConfigChange,
  type MachineConfigValues,
  type PublicSettings,
  type SafetyConfig,
} from "@spindlemate/protocol";
import { api, errorMessage } from "../../api.ts";
import { addToast, useStore } from "../../store.ts";
import { setPassword, logout } from "../../session.ts";
import { send } from "../../ws.ts";
import { NotifyButton } from "../Toasts.tsx";
import { useProjectStore } from "../../projectStore.ts";
import { useUi } from "../../ui.ts";
import { DEFAULT_ROTARY_DIMS, type RotaryDims } from "../../bed/rotary.ts";

type WritableKey = "safety" | "approvalMode" | "ai" | "camera" | "features";

export async function save(key: WritableKey, body: unknown, label: string): Promise<boolean> {
  try {
    const view = await api<PublicSettings>("PUT", `/api/settings/${key}`, body);
    useStore.setState({ settings: view });
    addToast({ level: "success", title: `${label} saved`, body: undefined });
    return true;
  } catch (e) {
    addToast({ level: "error", title: `${label} not saved`, body: errorMessage(e) });
    return false;
  }
}

export function Field(props: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="field">
      <span className="dim small">{props.label}</span>
      {props.children}
      {props.hint && <span className="dim small">{props.hint}</span>}
    </label>
  );
}

/** Number input that keeps the typed text (so "-" and "0." work) and reports the parsed value. */
export function NumInput(props: { value: string; onChange: (v: string) => void; step?: string }) {
  const bad = props.value.trim() === "" || !Number.isFinite(Number(props.value));
  return (
    <SignedInput value={props.value} step={props.step} aria-invalid={bad} className={bad ? "invalid" : undefined} onValue={props.onChange} />
  );
}

const CONFIRM_LABELS: [ConfirmCategory, string][] = [
  ["z_down", "Z moves down"],
  ["xy_below_clearance", "XY moves below clearance Z"],
  ["probe", "Probing"],
  ["spindle", "Spindle on"],
  ["laser", "Laser on"],
  ["offset_write", "Offset / zero writes"],
  ["job_start", "Starting a job"],
  ["homing", "Homing"],
  ["tool_change", "Tool change"],
  ["raw", "Raw console commands"],
  ["unknown", "Lines the checker can't model"],
];

export function SafetySection({ safety }: { safety: SafetyConfig }) {
  const [d, setD] = useState(() => ({
    clearanceZ: String(safety.clearanceZ),
    clearanceTolerance: String(safety.clearanceTolerance),
    positionTolerance: String(safety.positionTolerance),
    min: { x: String(safety.travel.min.x), y: String(safety.travel.min.y), z: String(safety.travel.min.z) },
    max: { x: String(safety.travel.max.x), y: String(safety.travel.max.y), z: String(safety.travel.max.z) },
    // missing key = confirm (fail closed)
    confirm: Object.fromEntries(CONFIRM_LABELS.map(([k]) => [k, safety.confirm[k] ?? true])) as Record<ConfirmCategory, boolean>,
    denylist: safety.denylist,
    requireProbeCheck: safety.requireProbeCheck !== false,
    useKnownSurfaces: safety.useKnownSurfaces !== false,
    repeats: safety.repeats ?? "fewer_stops",
  }));
  const [newDeny, setNewDeny] = useState("");
  const [busy, setBusy] = useState(false);

  const nums = [d.clearanceZ, d.clearanceTolerance, d.positionTolerance, ...Object.values(d.min), ...Object.values(d.max)];
  const valid = nums.every((n) => n.trim() !== "" && Number.isFinite(Number(n)));

  const submit = async () => {
    setBusy(true);
    const n = Number;
    const body: SafetyConfig = {
      clearanceZ: n(d.clearanceZ),
      clearanceTolerance: n(d.clearanceTolerance),
      positionTolerance: n(d.positionTolerance),
      travel: {
        min: { x: n(d.min.x), y: n(d.min.y), z: n(d.min.z) },
        max: { x: n(d.max.x), y: n(d.max.y), z: n(d.max.z) },
      },
      confirm: d.confirm,
      denylist: d.denylist,
      ...(d.requireProbeCheck ? {} : { requireProbeCheck: false }),
      useKnownSurfaces: d.useKnownSurfaces,
      repeats: d.repeats,
    };
    await save("safety", body, "Safety");
    setBusy(false);
  };

  const addDeny = () => {
    const v = newDeny.trim();
    if (v && !d.denylist.includes(v)) setD({ ...d, denylist: [...d.denylist, v] });
    setNewDeny("");
  };

  return (
    <fieldset className="settings-section">
      <legend>Limits and what asks first</legend>
      <div className="grid2">
        <Field label="Clearance Z (machine mm)" hint="XY moves at or above this Z are safe">
          <NumInput value={d.clearanceZ} onChange={(v) => setD({ ...d, clearanceZ: v })} />
        </Field>
        <Field label="Clearance tolerance (mm)">
          <NumInput value={d.clearanceTolerance} onChange={(v) => setD({ ...d, clearanceTolerance: v })} />
        </Field>
        <Field label="Position tolerance (mm)" hint="Allowed predicted-vs-actual deviation">
          <NumInput value={d.positionTolerance} onChange={(v) => setD({ ...d, positionTolerance: v })} />
        </Field>
      </div>
      <div className="dim small">Travel limits (machine mm)</div>
      <table className="kv travel">
        <thead>
          <tr><th /><th>X</th><th>Y</th><th>Z</th></tr>
        </thead>
        <tbody>
          {(["min", "max"] as const).map((side) => (
            <tr key={side}>
              <th>{side}</th>
              {(["x", "y", "z"] as const).map((a) => (
                <td key={a}>
                  <NumInput value={d[side][a]} onChange={(v) => setD({ ...d, [side]: { ...d[side], [a]: v } })} />
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      <div className="dim small">Ask before... (unchecked = run without asking)</div>
      <div className="checks">
        {CONFIRM_LABELS.map(([k, label]) => (
          <label key={k} className="check">
            <input type="checkbox" checked={d.confirm[k]} onChange={(e) => setD({ ...d, confirm: { ...d.confirm, [k]: e.target.checked } })} />
            {label}
          </label>
        ))}
      </div>
      <div className="dim small">Probe</div>
      <div className="checks">
        <label className="check">
          <input type="checkbox" checked={d.requireProbeCheck} onChange={(e) => setD({ ...d, requireProbeCheck: e.target.checked })} />
          Block probing after a failed probe check
        </label>
      </div>
      <div className="dim small">
        The check (M492.3) only passes within 10 s of the probe touching something, so it can fail for a probe that works. Any real touch clears it (a probe
        contact, or measuring the probe on the tool setter). Turn this off if your probe still can't pass it.
      </div>
      <div className="dim small">Earned trust</div>
      <div className="checks">
        <label className="check">
          <input type="checkbox" checked={d.useKnownSurfaces} onChange={(e) => setD({ ...d, useKnownSurfaces: e.target.checked })} />
          Trust surfaces the probe just measured
        </label>
      </div>
      <div className="dim small">
        After a probe touch, a fast move down that stays 2 mm above that spot, or a probe that ends within 3 mm past it, runs without asking. Forgotten after 30 min, an
        alarm, a reset, a tool change or a new tool length.
      </div>
      <div className="checks" role="radiogroup" aria-label="Repeats">
        {(
          [
            ["ask", "Repeats: ask every time"],
            ["fewer_stops", "Repeats: fewer stops on a clean repeat"],
            ["run_when_asked", "Repeats: …and run one without approval when I say so"],
          ] as const
        ).map(([k, label]) => (
          <label key={k} className="check">
            <input type="radio" name="repeats" checked={d.repeats === k} onChange={() => setD({ ...d, repeats: k })} />
            {label}
          </label>
        ))}
      </div>
      <div className="dim small">
        A clean repeat is the copilot's plan done again with small changes (X/Y within 2 mm, Z within 0.5 mm, A, slower feeds), same tool, tool length and work origin,
        within 2 h of the original and with no alarm since. The server checks it. It skips the stops the original had; the spindle, cuts, tool changes and offset
        writes always ask. "Without approval" needs two clean runs and your say-so in the chat.
      </div>
      <div className="dim small">Always blocked (command prefixes)</div>
      <div className="chips">
        {d.denylist.map((w) => (
          <span key={w} className="chip tag">
            {w}
            <button className="link" aria-label={`Remove ${w}`} onClick={() => setD({ ...d, denylist: d.denylist.filter((x) => x !== w) })}>✕</button>
          </span>
        ))}
      </div>
      <div className="btnrow tight">
        <input
          placeholder="Add command, e.g. M500"
          value={newDeny}
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          onChange={(e) => setNewDeny(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && addDeny()}
        />
        <button onClick={addDeny} disabled={newDeny.trim() === ""} title="Always block commands starting with this text">Add</button>
      </div>
      <div className="btnrow">
        <button className="active" disabled={!valid || busy} title="Save the limits, confirmations and blocked commands" onClick={() => void submit()}>Save safety</button>
      </div>
    </fieldset>
  );
}

export const MODES: [ApprovalMode, string, string][] = [
  ["per_step", "Per step", "Approve every step before it runs"],
  ["plan_with_checkpoints", "Plan with checkpoints", "Approve the plan once; risky steps pause for a confirm"],
  ["plan_and_chain", "Plan and chain", "Approve the plan once; only blocked steps stop it"],
];

/** Settings → Camera. The stream size is the Z1's own setting (config.txt), read and written on the machine. */
export function CameraSection() {
  const connection = useStore((s) => s.connection);
  const state = useStore((s) => s.status?.state);
  const idle = connection === "connected" && state === "Idle";
  const [current, setCurrent] = useState<number | null | undefined>(undefined); // undefined: not read yet; null: not in config.txt
  const [readError, setReadError] = useState<string | undefined>(undefined);
  const [choice, setChoice] = useState<number>(CAMERA_STREAM_DEFAULT);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState<string | undefined>(undefined);
  /** What Undo puts back after a change (null: the key wasn't in config.txt, so the Z1 default). */
  const [undo, setUndo] = useState<number | null | undefined>(undefined);

  const read = async () => {
    setReadError(undefined);
    try {
      const r = await api<MachineConfigValues>("GET", `/api/machine-config?key=${CAMERA_STREAM_KEY}`);
      const raw = r.values.find((v) => v.key === CAMERA_STREAM_KEY)?.value ?? null;
      const n = raw === null ? null : Number(raw);
      const code = n === null || !Number.isFinite(n) ? null : n;
      setCurrent(code);
      setChoice(code ?? CAMERA_STREAM_DEFAULT);
    } catch (e) {
      setReadError(errorMessage(e));
    }
  };
  // Read once the machine is Idle (and again if it reconnects).
  useEffect(() => {
    if (idle && current === undefined) void read();
  }, [idle]);

  const write = async (code: number, isUndo: boolean) => {
    setBusy(true);
    setSaved(undefined);
    try {
      const r = await api<MachineConfigChange>("PUT", "/api/machine-config", { key: CAMERA_STREAM_KEY, value: String(code) });
      const after = Number(r.after);
      setCurrent(after);
      setChoice(after);
      if (!r.changed) setSaved("Already set to that.");
      else if (isUndo) {
        setUndo(undefined);
        setSaved(`Back to ${framesizeLabel(after)}.`);
      } else {
        const before = r.before === null ? null : Number(r.before);
        setUndo(before === null || CAMERA_STREAM_CHOICES.includes(before) ? before : undefined);
        setSaved(`Set to ${framesizeLabel(after)}. The old value (${r.before === null ? "not set" : framesizeLabel(Number(r.before))}) is kept on the server.`);
        addToast({ level: "success", title: "Camera size saved on the Z1", body: "If the picture doesn't change size, restart the Z1." });
      }
    } catch (e) {
      addToast({ level: "error", title: "Camera size not changed", body: errorMessage(e) });
    }
    setBusy(false);
  };
  const submit = () => write(choice, false);

  const options = [...CAMERA_STREAM_CHOICES];
  if (typeof current === "number" && !options.includes(current)) options.unshift(current);
  const now =
    current === undefined ? (readError ? `Couldn't read it: ${readError}` : idle ? "Reading from the Z1…" : "Read when the Z1 is connected and Idle") : current === null ? "Not in config.txt (camera default)" : `Now ${framesizeLabel(current)}`;
  return (
    <fieldset className="settings-section">
      <legend>Camera</legend>
      <div className="grid2">
        <Field label="Source">
          <select value="z1" disabled>
            <option value="z1">Z1 built-in camera</option>
          </select>
        </Field>
        <Field label="Video stream size" hint={now}>
          <select aria-label="Video stream size" value={choice} disabled={current === undefined || busy} onChange={(e) => setChoice(Number(e.target.value))}>
            {options.map((c) => (
              <option key={c} value={c}>
                {framesizeLabel(c)}
                {c === CAMERA_STREAM_DEFAULT ? " · Z1 default" : ""}
                {CAMERA_STREAM_CHOICES.includes(c) ? "" : " · set elsewhere"}
              </option>
            ))}
          </select>
        </Field>
      </div>
      <p className="dim small">
        Saved in the Z1's config.txt (<code className="mono">{CAMERA_STREAM_KEY}</code>), so Makera's apps see it too. Bigger pictures cost WiFi bandwidth and frame rate. Only
        while the Z1 is Idle; the old value is kept on the server before each change.
      </p>
      {saved && <p className="small">{saved}</p>}
      <div className="btnrow">
        {readError && (
          <button className="ghost" disabled={!idle} onClick={() => void read()}>
            Read again
          </button>
        )}
        {undo !== undefined && (
          <button className="ghost" disabled={busy || !idle} onClick={() => void write(undo ?? CAMERA_STREAM_DEFAULT, true)}>
            Undo (back to {framesizeLabel(undo ?? CAMERA_STREAM_DEFAULT)})
          </button>
        )}
        <button className="active" disabled={busy || !idle || current === undefined || choice === current} onClick={() => void submit()}>
          {busy ? "Saving…" : "Save on the Z1"}
        </button>
      </div>
    </fieldset>
  );
}

export function AccountSection({ hasPassword }: { hasPassword: boolean }) {
  const [pw, setPw] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    setBusy(true);
    try {
      await setPassword(pw);
      addToast({ level: "success", title: hasPassword ? "Password changed" : "Password set", body: undefined });
      setPw("");
    } catch (e) {
      addToast({ level: "error", title: "Password not saved", body: errorMessage(e) });
    }
    setBusy(false);
  };
  return (
    <fieldset className="settings-section">
      <legend>Password</legend>
      <div className="btnrow tight">
        <input type="password" autoComplete="new-password" placeholder="New password (8+ characters)" value={pw} onChange={(e) => setPw(e.target.value)} />
        <button className="active" disabled={busy || pw === ""} onClick={() => void submit()}>{hasPassword ? "Change" : "Set"}</button>
        {hasPassword && <button title="Sign out of this browser" onClick={() => void logout()}>Sign out</button>}
      </div>
      <div className="dim small">Changing the password signs out every other session.</div>
    </fieldset>
  );
}

export function McpSection({ tokens }: { tokens: PublicSettings["mcpTokens"] }) {
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [fresh, setFresh] = useState<{ name: string; token: string } | undefined>(undefined);
  const [confirmId, setConfirmId] = useState<string | undefined>(undefined);
  const url = `${location.origin}/mcp`;
  const cmd = `claude mcp add --transport http z1 ${url} --header "Authorization: Bearer ${fresh?.token ?? "<token>"}"`;

  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      addToast({ level: "success", title: "Copied", body: undefined });
    } catch {
      addToast({ level: "warning", title: "Copy failed", body: "Select the text and copy it manually." });
    }
  };
  const create = async () => {
    setBusy(true);
    try {
      const r = await api<{ id: string; name: string; token: string }>("POST", "/api/mcp-tokens", { name: name.trim() === "" ? undefined : name.trim() });
      setFresh({ name: r.name, token: r.token });
      setName("");
    } catch (e) {
      addToast({ level: "error", title: "Token not created", body: errorMessage(e) });
    }
    setBusy(false);
  };
  const remove = async (id: string) => {
    setConfirmId(undefined);
    try {
      await api<unknown>("DELETE", `/api/mcp-tokens/${encodeURIComponent(id)}`);
      addToast({ level: "success", title: "Token deleted", body: undefined });
    } catch (e) {
      addToast({ level: "error", title: "Token not deleted", body: errorMessage(e) });
    }
  };

  return (
    <fieldset className="settings-section">
      <legend>MCP access</legend>
      <div className="dim small">Lets an AI agent (e.g. Claude Code) propose plans over MCP. Plans still wait for your approval here.</div>
      {fresh && (
        <div className="banner banner-warn stack" role="status">
          <strong>Token "{fresh.name}" (shown once, copy it now)</strong>
          <code className="tokenbox">{fresh.token}</code>
          <div className="btnrow tight">
            <button onClick={() => void copy(fresh.token)}>Copy token</button>
            <button onClick={() => setFresh(undefined)}>Done</button>
          </div>
          <div className="dim small">MCP URL: {url}</div>
          <code className="tokenbox">{cmd}</code>
          <div className="btnrow tight">
            <button onClick={() => void copy(cmd)}>Copy command</button>
          </div>
        </div>
      )}
      {tokens.length === 0 ? (
        <div className="dim small">No tokens yet.</div>
      ) : (
        <ul className="tokenlist">
          {tokens.map((t) => (
            <li key={t.id}>
              <span>
                <strong>{t.name}</strong> <span className="dim small">{new Date(t.createdAt).toLocaleString()}</span>
              </span>
              {confirmId === t.id ? (
                <span className="confirm">
                  <span className="dim small">Delete? Agents using it lose access.</span>
                  <button className="danger" onClick={() => void remove(t.id)}>Delete</button>
                  <button onClick={() => setConfirmId(undefined)}>Keep</button>
                </span>
              ) : (
                <button onClick={() => setConfirmId(t.id)}>Delete</button>
              )}
            </li>
          ))}
        </ul>
      )}
      <div className="btnrow tight">
        <input placeholder="Token name, e.g. claude-code" value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === "Enter" && void create()} />
        <button className="active" disabled={busy} onClick={() => void create()}>Create token</button>
      </div>
    </fieldset>
  );
}

const DIM_FIELDS: { k: keyof RotaryDims; label: string; hint?: string }[] = [
  { k: "axisY", label: "Axis Y (machine mm)", hint: "used when the setup, its work origin and the machine config don't say" },
  { k: "axisZ", label: "Axis Z (machine mm)", hint: "used when the setup and its work origin don't say (the config can't)" },
  { k: "headX", label: "Chuck back face X (machine mm)", hint: "used when the machine config can't be read" },
  { k: "axisHeight", label: "Axis above base bottom" },
  { k: "baseLength", label: "Base length (X)" },
  { k: "baseWidth", label: "Base width (Y)" },
  { k: "headLength", label: "Headstock length (X)" },
  { k: "chuckDiameter", label: "Chuck Ø" },
  { k: "chuckLength", label: "Chuck length" },
  { k: "tailLength", label: "Tailstock length" },
];

const fmt = (n: number | undefined) => (n === undefined ? "—" : String(Math.round(n * 1000) / 1000));

/** Rotary (4th axis): what the machine reports, and the drawing's sizes (this browser). */
export function RotarySection() {
  const fw = useProjectStore((s) => s.rotary);
  const dims = useUi((s) => s.rotaryDims);
  const manual = useUi((s) => s.rotaryManual);
  const [d, setD] = useState<Record<keyof RotaryDims, string>>(() => Object.fromEntries(DIM_FIELDS.map((f) => [f.k, String(dims[f.k])])) as Record<keyof RotaryDims, string>);
  const parsed = DIM_FIELDS.map((f) => [f.k, Number(d[f.k])] as const);
  const ok = parsed.every(([k, v]) => d[k].trim() !== "" && Number.isFinite(v));
  const apply = () => useUi.setState({ rotaryDims: { ...dims, ...Object.fromEntries(parsed) } });
  const reset = () => {
    useUi.setState({ rotaryDims: { ...DEFAULT_ROTARY_DIMS } });
    setD(Object.fromEntries(DIM_FIELDS.map((f) => [f.k, String(DEFAULT_ROTARY_DIMS[f.k])])) as Record<keyof RotaryDims, string>);
  };
  return (
    <fieldset className="settings-section">
      <legend>Rotary (4th axis)</legend>
      <div className="small dim">
        The firmware can't report whether the module is mounted. The bed shows it when the current setup uses the rotary, the toolpath has A moves, or you turn on the
        "4th axis" chip ({manual === undefined ? "automatic now" : manual ? "forced on in this browser" : "forced off in this browser"}).
      </div>
      <table className="kv" style={{ marginTop: 8 }}>
        <tbody>
          <tr>
            <th>A homing (FuncSetting bit 0)</th>
            <td className="mono">{fw?.capable === undefined ? "unknown" : fw.capable ? `yes (${fw.funcSetting})` : `no (${fw.funcSetting})`}</td>
          </tr>
          <tr>
            <th>Axis Y · chuck X (config)</th>
            <td className="mono">
              {fmt(fw?.axisY)} · {fmt(fw?.headX)}
            </td>
          </tr>
          <tr>
            <th>Probe surface above axis</th>
            <td className="mono">{fmt(fw?.probeAboveAxis)}</td>
          </tr>
          <tr>
            <th>Config read</th>
            <td className="mono">{fw?.readAt ? new Date(fw.readAt).toLocaleTimeString() : "not yet"}{fw?.error ? ` · ${fw.error}` : ""}</td>
          </tr>
        </tbody>
      </table>
      <div className="dim small" style={{ marginTop: 8 }}>
        Drawing sizes and fallback positions (mm, approximate; saved in this browser). The module is drawn schematically, not to Makera's dimensions.
      </div>
      <div className="grid2">
        {DIM_FIELDS.map((f) => (
          <Field key={f.k} label={f.label} {...(f.hint ? { hint: f.hint } : {})}>
            <NumInput value={d[f.k]} onChange={(v) => setD({ ...d, [f.k]: v })} />
          </Field>
        ))}
      </div>
      <div className="btnrow" style={{ marginTop: 8 }}>
        <button disabled={!ok} title="Use these drawing sizes for the 4th-axis module on the bed" onClick={apply}>Apply</button>
        <button title="Restore the default drawing sizes" onClick={reset}>Defaults</button>
      </div>
    </fieldset>
  );
}

/** Plain words for suggestion triggers (FeatureSettings.neverSuggest holds their ids). */
const TRIGGER_LABEL: Record<string, string> = {
  file_repeat: "Running the same file again",
  multi_file_session: "Several files with hand work in between",
  probe_then_typed_offset: "A probe followed by an offset typed by hand",
  repo_without_process: "A repo or folder with no steps yet",
  wcs_changed_since_last_run: "A work origin that changed since the file last ran",
  manual_tool_calibrate: "Measuring the tool length by hand after a tool change",
};

function FeatureRow(props: { name: string; what: string; status: string; on: boolean | undefined }) {
  return (
    <li className="feat">
      <div>
        <b>{props.name}</b>
        <span className="dim small">{props.what}</span>
      </div>
      <span className={`chip ${props.on === true ? "ok" : props.on === false ? "" : "faint"}`}>{props.status}</span>
    </li>
  );
}

/**
 * Settings → Copilot → Safety → Code in Parts: what the copilot may do with a Part's code. Saved with the features
 * (each change saves at once, like Features).
 */
export function CopilotCodeSection({ settings }: { settings: PublicSettings }) {
  const [pending, setPending] = useState<PublicSettings["features"] | undefined>(undefined);
  const f = pending ?? settings.features;
  const busy = pending !== undefined;
  const put = async (next: PublicSettings["features"]) => {
    setPending(next);
    await save("features", next, "Copilot code settings");
    setPending(undefined);
  };
  const on = f.aiCodes !== false;
  const radio = <K extends "codePush" | "codeAsk">(key: K, label: string, opts: readonly (readonly [PublicSettings["features"][K], string, string])[]) => (
    <div className="checks" role="radiogroup" aria-label={label}>
      <div className="dim small">{label}</div>
      {opts.map(([v, name, hint]) => (
        <label key={v} className="feat-toggle">
          <input type="radio" name={key} checked={(f[key] ?? opts[0]![0]) === v} disabled={busy || !on} onChange={() => void put({ ...f, [key]: v })} />
          <span>
            <b>{name}</b>
            <span className="dim small">{hint}</span>
          </span>
        </label>
      ))}
    </div>
  );
  return (
    <div className="cs-sub features" role="group" aria-labelledby="copilot-code-h">
      <h3 className="cs-subh" id="copilot-code-h">Code in Parts</h3>
      <p className="cs-why">What the copilot may do with a Part's files and code. None of this moves the machine: that is always a plan you approve.</p>
      <label className="feat-toggle">
        <input type="checkbox" checked={on} disabled={busy} onChange={(e) => void put({ ...f, aiCodes: e.target.checked })} />
        <span>
          <b>Edits and runs code in Parts</b>
          <span className="dim small">
            The copilot can edit files in the open Part, run its scripts (Python, uv) in a sandbox that can only write inside the Part's folder and can't read your keys or the
            controller's data, and commit. Off: it can still read the Part, and tells you what it would change.
          </span>
        </span>
      </label>
      {radio("codeAsk", "Ask before running a command", [
        ["never", "Never", "Commands run in the sandbox without asking. You see each one in the chat."],
        ["changed", "Only code it changed", "Your code runs straight away (uv run, python, pytest on files from your commits, and simple reads). It asks in the Now bar before running code the copilot changed or a command it wrote itself."],
        ["always", "Always", "Every command waits for your OK in the Now bar."],
      ] as const)}
      <label className="feat-toggle">
        <input type="checkbox" checked={f.codeNetwork !== false} disabled={busy || !on} onChange={(e) => void put({ ...f, codeNetwork: e.target.checked })} />
        <span>
          <b>Code can use the network</b>
          <span className="dim small">Lets uv and pip install packages. A script could also send the Part's own files somewhere. Off: no network in the sandbox; scripts that only use what's installed still work.</span>
        </span>
      </label>
      {radio("codePush", "Pushing commits", [
        ["off", "Don't push", "The copilot commits on the controller branch; you push."],
        ["controller", "To the controller branch", "It pushes the controller branch to origin/controller. Merging into main stays your call."],
        ["upstream", "To the controller branch and main", "It also moves main (the Part's upstream branch) up to the controller branch, only when that's a fast-forward. Never forced."],
      ] as const)}
    </div>
  );
}

/** Settings → Features: the opt-in helpers, what each does, and whether it's on. */
export function FeaturesSection({ settings }: { settings: PublicSettings }) {
  const parts = useProjectStore((s) => s.parts.length);
  // shown at once while saving; the server's broadcast settles it (a failed save falls back)
  const [pending, setPending] = useState<PublicSettings["features"] | undefined>(undefined);
  const f = pending ?? settings.features;
  const busy = pending !== undefined;
  const put = async (next: PublicSettings["features"]) => {
    setPending(next);
    await save("features", next, "Features");
    setPending(undefined);
  };
  const tokens = settings.mcpTokens.length;
  return (
    <fieldset className="settings-section features" aria-labelledby="features-legend">
      <legend id="features-legend">Features</legend>
      <p className="dim small">Optional helpers on top of the plain controller. Jogging, running files and the safety checks work without any of them.</p>
      <label className="feat-toggle">
        <input type="checkbox" checked={f.suggestions} disabled={busy} onChange={(e) => void put({ ...f, suggestions: e.target.checked })} />
        <span>
          <b>Suggestions</b>
          <span className="dim small">The lightbulb in the top bar offers help when something you did could be saved or automated, like running the same file twice. One at a time.</span>
        </span>
      </label>
      <label className="feat-toggle">
        <input type="checkbox" checked={f.aiMarksSteps === true} disabled={busy} onChange={(e) => void put({ ...f, aiMarksSteps: e.target.checked })} />
        <span>
          <b>AI marks run steps done</b>
          <span className="dim small">The copilot and MCP agents mark a run's step done or skipped themselves, with what was done. Off: they ask, and you confirm in the Now bar.</span>
        </span>
      </label>
      <label className="feat-toggle">
        <input type="checkbox" checked={f.showGcode === true} disabled={busy} onChange={(e) => void put({ ...f, showGcode: e.target.checked })} />
        <span>
          <b>Show G-code expanded</b>
          <span className="dim small">Plan cards and step details show each step's G-code. Off: it stays folded under "G-code" until you open it.</span>
        </span>
      </label>
      <p className="dim small">
        The copilot editing and running code in Parts, and where it may push, are under Copilot → Safety.
      </p>
      {f.neverSuggest.length > 0 && (
        <div className="never">
          <div className="lbl">Not suggested again</div>
          <ul>
            {f.neverSuggest.map((t) => (
              <li key={t}>
                <span>{TRIGGER_LABEL[t] ?? t}</span>
                <button className="small" disabled={busy} title="Offer this kind of suggestion again" onClick={() => void put({ ...f, neverSuggest: f.neverSuggest.filter((x) => x !== t) })}>
                  Allow again
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
      <ul className="feats" aria-label="Optional features">
        <FeatureRow
          name="Copilot"
          what="Chat about the machine and the loaded file. Anything that moves the machine is a plan that waits for your OK."
          status={settings.ai.hasApiKey ? "API key set" : "no API key saved"}
          on={settings.ai.hasApiKey}
        />
        <FeatureRow name="Parts and runs" what="Keep a job's files, setups and steps so you can make it again, with a piece count and a traveler per piece." status={parts > 0 ? `${parts} Part${parts === 1 ? "" : "s"}` : "no Parts yet"} on={parts > 0} />
        <FeatureRow name="Camera" what="Watch the bed through the Z1's built-in camera (the Camera tab)." status="Z1 camera" on={true} />
        <FeatureRow name="MCP access" what="Let outside AI agents read the machine and propose plans, each with its own token (see MCP access below)." status={tokens > 0 ? `${tokens} token${tokens === 1 ? "" : "s"}` : "no tokens"} on={tokens > 0} />
        <FeatureRow name="Notifications" what="Alerts on your phone, with buttons, when something needs you or a job ends (see Notifications)." status="iOS app" on={undefined} />
      </ul>
      <p className="dim small">
        Safety features are always on and aren't listed: jogs stop at the travel limits, <code>G10 L2</code> is never sent (on the Z1 it clears the tool length), probe registration is tracked, and every offset change goes in the journal with its cause.
      </p>
    </fieldset>
  );
}

/** Connection controls + diagnose (formerly the top bar's Release/Reconnect and the Diagnose panel). */
export function MachineSection() {
  const { diagnose, link, identity, connection } = useStore();
  const off = link !== "open";
  return (
    <fieldset className="settings-section">
      <legend>Machine</legend>
      <div className="small dim">
        {identity ? [identity.name ?? identity.host, identity.model, identity.serial, identity.firmware && `fw ${identity.firmware}`].filter(Boolean).join(" · ") : "No machine identified"} · {connection}
      </div>
      <div className="btnrow" style={{ marginTop: 8 }}>
        <button disabled={off} onClick={() => send({ type: "release" })} title="Disconnect so another app (Makera CAM) can use the machine">Release</button>
        <button disabled={off} title="Reconnect to the machine after a Release or a lost link" onClick={() => send({ type: "reconnect" })}>Reconnect</button>
        <button disabled={off} title="Ask the machine for its diagnose report" onClick={() => send({ type: "diagnose" })}>Read diagnose</button>
        <NotifyButton />
      </div>
      {diagnose && (
        <>
          <div className="btnrow" style={{ margin: "8px 0" }}>
            <span className="chip">RSSI {diagnose.rssi ?? "---"} dBm</span>
            <span className={`chip ${diagnose.eStop ? "bad" : ""}`}>E-stop {diagnose.eStop === undefined ? "?" : diagnose.eStop ? "PRESSED" : "ok"}</span>
          </div>
          <table className="kv">
            <tbody>
              {Object.entries(diagnose.fields).map(([k, v]) => (
                <tr key={k}>
                  <th>{k}</th>
                  <td className="mono">{v.join(", ")}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </fieldset>
  );
}
