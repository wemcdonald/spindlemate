import { useEffect, useMemo, useState } from "react";
import { AI_EFFORTS, AI_SUBSCRIPTION_CLI, AI_SUBSCRIPTION_LABEL, AI_TIER_PREFIX, type AiAccess, type AiEffort, type AiModelChoice, type AiModelList, type AiProvider, type AiSettingsInput, type AiTestResult, type ApprovalMode, type PublicSettings } from "@spindlemate/protocol";
import { api, errorMessage } from "../../api.ts";
import { Icon } from "../shell/icons.tsx";
import { CopilotCodeSection, MODES, save } from "./sections.tsx";

/**
 * Settings → Copilot (layout A, 2026-12-09): the providers as a list, the chosen one open in place
 * with its own access (key), model (a tier to follow or one model), thinking and advanced fields;
 * then Safety: how plans are approved and what the copilot may do with a Part's code. Model,
 * thinking and advanced are a draft with Save / Undo; the key and the Safety choices save at once.
 */

type Ai = PublicSettings["ai"];

const EFFORT_LABEL: Record<AiEffort, string> = { low: "Low", medium: "Medium", high: "High", xhigh: "Extra high", max: "Max" };

const PROVIDERS: { id: AiProvider; name: string; hint: string; env: string | undefined }[] = [
  { id: "anthropic", name: "Anthropic", hint: "Claude", env: "ANTHROPIC_API_KEY" },
  { id: "openai", name: "OpenAI", hint: "GPT", env: "OPENAI_API_KEY" },
  { id: "google", name: "Google", hint: "Gemini", env: "GEMINI_API_KEY" },
  { id: "xai", name: "xAI", hint: "Grok", env: "XAI_API_KEY" },
  { id: "openrouter", name: "OpenRouter", hint: "many models, one key", env: "OPENROUTER_API_KEY" },
  { id: "custom", name: "Custom", hint: "OpenAI-compatible: Ollama, LM Studio…", env: undefined },
];
const providerName = (p: AiProvider) => PROVIDERS.find((x) => x.id === p)?.name ?? p;

/** The thinking levels each provider takes (custom servers: none). */
const PROVIDER_EFFORTS: Record<AiProvider, readonly AiEffort[]> = {
  anthropic: AI_EFFORTS,
  openai: AI_EFFORTS,
  google: ["low", "medium", "high"],
  xai: ["low", "high"],
  openrouter: ["low", "medium", "high", "xhigh"],
  custom: [],
};

interface Draft {
  provider: AiProvider;
  access: AiAccess;
  model: string;
  effort: AiEffort | undefined;
  baseUrl: string;
  fallbacks: boolean;
  maxTokens: string;
}

/** A provider's saved settings as a draft (each provider keeps its own). */
const draftFor = (ai: Ai, p: AiProvider): Draft => {
  const e = ai.providers[p];
  return { provider: p, access: e.access, model: e.model, effort: e.effort, baseUrl: e.baseUrl ?? "", fallbacks: e.fallbacks, maxTokens: e.maxTokens === undefined ? "" : String(e.maxTokens) };
};
const draftOf = (ai: Ai): Draft => draftFor(ai, ai.provider);
const same = (a: Draft, b: Draft) => JSON.stringify(a) === JSON.stringify(b);

function bodyOf(d: Draft): AiSettingsInput {
  const n = d.maxTokens.trim() === "" ? null : Math.round(Number(d.maxTokens));
  return { provider: d.provider, access: d.access, model: d.model.trim(), baseUrl: d.baseUrl.trim(), effort: d.effort ?? null, fallbacks: d.fallbacks, maxTokens: n };
}

/** "Opus 5.5" for the nav, from a model id. */
export function shortModel(id: string): string {
  const m = /^claude-([a-z]+)-(\d+)(?:-(\d+))?/.exec(id);
  if (!m) return id.length > 18 ? `${id.slice(0, 17)}…` : id;
  const fam = m[1]!.charAt(0).toUpperCase() + m[1]!.slice(1);
  return `${fam} ${m[2]}${m[3] ? `.${m[3]}` : ""}`;
}

function useModels(provider: AiProvider, baseUrl: string): { list: AiModelList | undefined; loading: boolean; refresh: () => void } {
  const [list, setList] = useState<AiModelList | undefined>(undefined);
  const [loading, setLoading] = useState(false);
  const [n, setN] = useState(0);
  useEffect(() => {
    let live = true;
    setLoading(true);
    const t = setTimeout(() => {
      const q = new URLSearchParams({ provider, baseUrl, ...(n > 0 ? { refresh: "1" } : {}) });
      api<AiModelList>("GET", `/api/ai/models?${q.toString()}`)
        .then((r) => live && setList(r))
        .catch((e: unknown) => live && setList({ provider, models: [], source: "builtin", error: errorMessage(e) }))
        .finally(() => live && setLoading(false));
    }, 250);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [provider, baseUrl, n]);
  return { list, loading, refresh: () => setN(n + 1) };
}

function ModelPicker({ draft, set, list, loading, refresh }: { draft: Draft; set: (p: Partial<Draft>) => void; list: AiModelList | undefined; loading: boolean; refresh: () => void }) {
  const [typing, setTyping] = useState(false);
  const models = list?.models ?? [];
  const tiers = list?.tiers ?? [];
  const isTier = draft.model.startsWith(AI_TIER_PREFIX);
  const known = models.some((m) => m.id === draft.model);
  const asked = draft.provider === "custom" ? "the server" : providerName(draft.provider);
  const specific = !isTier;
  const firstModel = models[0]?.id;
  const when = list?.fetchedAt ? `checked ${ago(list.fetchedAt)}` : list?.source === "provider" ? "checked just now" : undefined;
  return (
    <div className="cs-tiers" role="radiogroup" aria-label="Model">
      {list?.source === "builtin" && list.error && (
        <p className="cs-note warn">
          Couldn't ask {asked} for its models: {list.error}
          {models.length ? " These are the models this version knows." : ""}
        </p>
      )}
      {list?.source === "cache" && list.error && <p className="cs-note warn">Couldn't ask {asked} again: {list.error} This is its list from before.</p>}
      {tiers.map((t) => {
        const on = t.ref === draft.model;
        return (
          <button key={t.ref} type="button" role="radio" aria-checked={on} className={`cs-t ${on ? "on" : ""}`} onClick={() => set({ model: t.ref })}>
            <span className="cs-radio" aria-hidden="true" />
            <b>Newest {t.label}</b>
            <span className="cs-t-now">{t.name ? `now ${t.name}` : "none listed yet"}</span>
            <span className="sp" />
            {t.model && <code className="codetag">{t.model}</code>}
          </button>
        );
      })}
      <div className={`cs-t ${specific ? "on" : ""}`}>
        <button type="button" role="radio" aria-checked={specific} className="cs-t-pick" onClick={() => !specific && set({ model: firstModel ?? "" })}>
          <span className="cs-radio" aria-hidden="true" />
          <b>{tiers.length ? "A specific model" : "Model"}</b>
        </button>
        <span className="sp" />
        {typing ? (
          <input className="cs-typed" autoFocus spellCheck={false} autoCapitalize="off" aria-label="Model ID" value={draft.model} placeholder="e.g. claude-opus-5-5" onChange={(e) => set({ model: e.target.value })} />
        ) : (
          <select aria-label="Specific model" value={specific ? draft.model : ""} onChange={(e) => set({ model: e.target.value })}>
            {!specific && <option value="">Pick one…</option>}
            {specific && !known && draft.model !== "" && <option value={draft.model}>{draft.model} (typed in)</option>}
            {specific && draft.model === "" && <option value="">Pick one…</option>}
            {models.map((m) => (
              <option key={m.id} value={m.id}>
                {m.name === m.id ? m.id : `${m.name} · ${m.id}`}
              </option>
            ))}
          </select>
        )}
      </div>
      <p className="cs-h">
        {tiers.length ? `"Newest" moves up by itself when ${asked} ships a newer model (you get a note); a specific model stays put. ` : ""}
        {loading ? "Asking the provider…" : `${models.length} model${models.length === 1 ? "" : "s"} from ${asked}${when ? `, ${when}` : ""}.`}{" "}
        <button className="link small" onClick={refresh} title="Ask the provider again">
          Refresh
        </button>
        {" · "}
        <button className="link small" aria-pressed={typing} onClick={() => setTyping(!typing)}>
          {typing ? "Pick from the list" : "Type a model ID"}
        </button>
      </p>
    </div>
  );
}

function ago(ts: number): string {
  const m = Math.round((Date.now() - ts) / 60000);
  if (m < 1) return "just now";
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h} h ago` : `${Math.round(h / 24)} days ago`;
}

/** Access: the provider's key (where it comes from; never shown), and a connection test. Saves at once. */
function KeyField({ ai, draft, set }: { ai: Ai; draft: Draft; set: (p: Partial<Draft>) => void }) {
  const [entering, setEntering] = useState(false);
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [test, setTest] = useState<AiTestResult | undefined>(undefined);
  const [testing, setTesting] = useState(false);
  const p = ai.providers[draft.provider];
  const store = async (apiKey: string) => {
    setBusy(true);
    // only the key, for the provider on screen: an unsaved draft stays a draft, the active provider stays active
    const ok = await save("ai", { provider: draft.provider, apiKey, activate: false } satisfies AiSettingsInput, apiKey ? "API key" : "API key cleared");
    if (ok) {
      setKey("");
      setEntering(false);
    }
    setBusy(false);
  };
  const runTest = async () => {
    setTesting(true);
    setTest(undefined);
    try {
      setTest(await api<AiTestResult>("POST", "/api/ai/test", bodyOf(draft)));
    } catch (e) {
      setTest({ ok: false, model: draft.model, ms: 0, reply: undefined, error: errorMessage(e) });
    }
    setTesting(false);
  };
  const envName = PROVIDERS.find((x) => x.id === draft.provider)?.env;
  const cli = AI_SUBSCRIPTION_CLI[draft.provider];
  const sub = p.subscription;
  const viaSub = cli !== undefined && draft.access === "subscription";
  const cliName = cli === "claude" ? "Claude Code" : "Codex";
  const subState = !sub ? "Checking…" : !sub.found ? `${cliName} isn't installed on this server.` : sub.signedIn === false ? (sub.detail ?? `${cliName} isn't signed in.`) : (sub.detail ?? `${cliName} ${sub.version ?? ""}`.trim());
  const testBtn = (
    <button className="link small" disabled={testing || draft.model.trim() === ""} onClick={() => void runTest()} title="One short request with the settings on this page (saved or not)">
      {testing ? "Testing…" : "Test the connection"}
    </button>
  );
  const result = (
    <>
      {test?.ok && (
        <p className="cs-ok" role="status">
          <Icon.check /> {test.model} answered in {(test.ms / 1000).toFixed(1)} s{test.reply ? `: “${test.reply}”` : ""}
        </p>
      )}
      {test && !test.ok && (
        <p className="cs-bad small" role="status">
          Didn't work: {test.error}
        </p>
      )}
    </>
  );
  const keyBlock = (
    <div className="cs-access" aria-label="API key" role="group">
      <div className="cs-keyrow">
        <span className={`cs-dot ${p.keySource === "none" ? "none" : "ok"}`} aria-hidden="true" />
        {p.keySource === "stored" && <span>API key stored on this server</span>}
        {p.keySource === "env" && (
          <span>
            API key from the server's environment (<code>{p.envKey}</code>)
          </span>
        )}
        {p.keySource === "none" && <span>{draft.provider === "custom" ? "No key (a local server may not need one)" : "No API key yet"}</span>}
        {!entering && (
          <button className="small" onClick={() => setEntering(true)}>
            {p.keySource === "stored" ? "Replace" : "Add a key"}
          </button>
        )}
        {!entering && p.keySource === "stored" && (
          <button className="small ghost" disabled={busy} onClick={() => void store("")}>
            Remove
          </button>
        )}
      </div>
      {entering && (
        <div className="cs-keyentry">
          <input type="password" autoComplete="off" autoFocus aria-label="API key" placeholder={`Paste ${providerName(draft.provider)}'s key`} value={key} onChange={(e) => setKey(e.target.value)} />
          <button className="primary small" disabled={busy || key.trim() === ""} onClick={() => void store(key.trim())}>
            Save key
          </button>
          <button className="ghost small" onClick={() => (setEntering(false), setKey(""))}>
            Cancel
          </button>
        </div>
      )}
      <p className="cs-h">
        Kept on this server; the browser never sees it.
        {p.keySource === "none" && envName ? (
          <>
            {" "}
            Or set <code>{envName}</code> where the server starts.
          </>
        ) : p.keySource === "env" ? " A key stored here would be used instead." : ""}{" "}
        {!cli && testBtn}
      </p>
      {!cli && result}
    </div>
  );
  if (!cli) return keyBlock;
  const subOk = sub?.found === true && sub.signedIn !== false;
  return (
    <div className="cs-accessopts" role="radiogroup" aria-label="Access">
      <div className={`cs-acc ${!viaSub ? "on" : ""}`}>
        <button type="button" role="radio" aria-checked={!viaSub} className="cs-t-pick" onClick={() => set({ access: "key" })}>
          <span className="cs-radio" aria-hidden="true" />
          <b>API key</b>
        </button>
        {!viaSub ? keyBlock : <span className="cs-h">{p.keySource === "none" ? "none yet" : p.keySource === "env" ? "from the environment" : "stored"}</span>}
      </div>
      <div className={`cs-acc ${viaSub ? "on" : ""}`}>
        <button type="button" role="radio" aria-checked={viaSub} className="cs-t-pick" onClick={() => set({ access: "subscription" })}>
          <span className="cs-radio" aria-hidden="true" />
          <b>My {cli === "claude" ? "Claude" : "ChatGPT"} subscription</b>
        </button>
        <span className={`cs-h ${viaSub && !subOk ? "warn" : ""}`}>
          through {cliName} on this computer, signed in as you. It uses your plan's limits, not an API bill. {subState}
        </span>
      </div>
      <p className="cs-h">{testBtn}</p>
      {result}
    </div>
  );
}

/** Copilot → Safety: what any plan (copilot, MCP client, routine, run step) asks before it moves the machine. */
export function ApprovalCard({ mode }: { mode: ApprovalMode }) {
  const [busy, setBusy] = useState(false);
  const pick = async (m: ApprovalMode) => {
    setBusy(true);
    await save("approvalMode", { value: m }, "Plan approval");
    setBusy(false);
  };
  return (
    <div className="cs-sub" role="group" aria-label="Approving plans">
      <h3 className="cs-subh">Approving plans</h3>
      <p className="cs-why">What you approve before a plan moves the machine. Every plan: the copilot's, an MCP client's, routines and run steps. The kinds of step under Settings → Safety still ask on their own.</p>
      <div className="cs-modes" role="radiogroup" aria-label="Approving plans">
        {MODES.map(([m, label, hint]) => (
          <button key={m} type="button" role="radio" aria-checked={mode === m} disabled={busy} className={`cs-mode ${mode === m ? "on" : ""}`} onClick={() => void pick(m)}>
            <span className="cs-radio" aria-hidden="true" />
            {label}
            <span className="dim small"> · {hint}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

export function CopilotSettings({ settings }: { settings: PublicSettings }) {
  const ai = settings.ai;
  const saved = useMemo(() => draftOf(ai), [ai]);
  const [draft, setDraft] = useState<Draft>(saved);
  useEffect(() => setDraft(saved), [saved]);
  const set = (p: Partial<Draft>) => setDraft((d) => ({ ...d, ...p }));
  const { list, loading, refresh } = useModels(draft.provider, draft.baseUrl.trim());
  const [busy, setBusy] = useState(false);
  const dirty = !same(draft, saved);
  const runs = draft.model.startsWith(AI_TIER_PREFIX) ? list?.tiers?.find((t) => t.ref === draft.model)?.model : draft.model;
  const model = list?.models.find((m) => m.id === runs);
  const efforts = model?.efforts && model.efforts.length ? model.efforts : PROVIDER_EFFORTS[draft.provider];
  const noThinking = efforts.length === 0;
  const needsAddress = draft.provider === "custom" && draft.baseUrl.trim() === "";
  const maxBad = draft.maxTokens.trim() !== "" && !(Number.isInteger(Number(draft.maxTokens)) && Number(draft.maxTokens) >= 1024 && Number(draft.maxTokens) <= 128000);
  const pickProvider = (p: AiProvider) => {
    if (p === draft.provider) return;
    // each provider keeps its own settings: switching back brings them back
    setDraft(p === saved.provider ? saved : draftFor(ai, p));
  };
  const submit = async () => {
    setBusy(true);
    await save("ai", bodyOf(draft), "Copilot settings");
    setBusy(false);
  };
  const fields = (
    <div className="cs-open" aria-label={`${providerName(draft.provider)} settings`} role="group">
      {draft.provider === "custom" && (
        <div className="cs-f">
          <div className="cs-l">Address</div>
          <div>
            <input value={draft.baseUrl} placeholder="e.g. http://localhost:11434/v1" spellCheck={false} autoCapitalize="off" aria-label="Server address" aria-invalid={needsAddress} onChange={(e) => set({ baseUrl: e.target.value })} />
            <p className="cs-h">An OpenAI-compatible server: Ollama, LM Studio, vLLM, llama.cpp.</p>
          </div>
        </div>
      )}
      <div className="cs-f">
        <div className="cs-l">Access</div>
        <KeyField ai={ai} draft={draft} set={set} />
      </div>
      <div className="cs-f">
        <div className="cs-l">Model</div>
        <ModelPicker draft={draft} set={set} list={list} loading={loading} refresh={refresh} />
      </div>
      <div className="cs-f">
        <div className="cs-l">Thinking</div>
        <div>
          {noThinking ? (
            <p className="cs-h">{draft.provider === "custom" ? "Not sent to custom servers." : "This model doesn't take a thinking level."}</p>
          ) : (
            <>
              <div className="cs-seg" role="radiogroup" aria-label="Thinking">
                {efforts.map((e) => {
                  const on = (draft.effort ?? ai.effortDefault) === e;
                  return (
                    <button key={e} type="button" role="radio" aria-checked={on} className={on ? "on" : ""} onClick={() => set({ effort: e === ai.effortDefault ? undefined : e })}>
                      {EFFORT_LABEL[e]}
                      {e === ai.effortDefault && <small> · default</small>}
                    </button>
                  );
                })}
              </div>
              <p className="cs-h">How long it thinks before answering. More is slower and costs more.</p>
            </>
          )}
        </div>
      </div>
      <details className="cs-adv">
        <summary>
          Advanced: {draft.provider === "custom" ? "" : "server address, "}
          {draft.provider === "anthropic" ? "refusal fallbacks, " : ""}longest reply
        </summary>
        <div className="cs-adv-b">
          {draft.provider !== "custom" && (
            <label className="field">
              <span className="dim small">Server address</span>
              <input value={draft.baseUrl} placeholder={`${providerName(draft.provider)}'s own`} spellCheck={false} autoCapitalize="off" onChange={(e) => set({ baseUrl: e.target.value })} />
            </label>
          )}
          <label className="field">
            <span className="dim small">Longest reply (tokens)</span>
            <input inputMode="numeric" value={draft.maxTokens} placeholder="provider default" aria-invalid={maxBad} className={maxBad ? "invalid" : undefined} onChange={(e) => set({ maxTokens: e.target.value })} />
            {maxBad && <span className="cs-bad small">1024 to 128000, or empty for the default</span>}
          </label>
          {draft.provider === "anthropic" && (
            <label className="check">
              <input type="checkbox" checked={draft.fallbacks} onChange={(e) => set({ fallbacks: e.target.checked })} />
              <span>
                Refusal fallbacks <span className="dim small">· if a reply is refused, Anthropic retries it on a fallback model</span>
              </span>
            </label>
          )}
        </div>
      </details>
    </div>
  );
  return (
    <div className="cs">
      <div className="cs-grp">
        <h2 className="cs-grph">Provider</h2>
        <p className="cs-why">Who runs the model. Each provider keeps its own key and model, so switching back is one click. A different provider or model starts a new conversation.</p>
        <div className="cs-plist" role="radiogroup" aria-label="Provider">
          {PROVIDERS.map((p) => {
            const on = draft.provider === p.id;
            return (
              <div key={p.id} className={`cs-pi-wrap ${on ? "on" : ""}`}>
                <button type="button" role="radio" aria-checked={on} className={`cs-pi ${on ? "on" : ""}`} onClick={() => pickProvider(p.id)}>
                  <span className="cs-radio" aria-hidden="true" />
                  <b>{p.name}</b>
                  <ProviderStatus ai={ai} p={p.id} />
                  <span className="cs-pi-r">{ai.provider === p.id ? "in use" : p.hint}</span>
                </button>
                {on && fields}
              </div>
            );
          })}
        </div>
      </div>
      {dirty && (
        <div className="cs-savebar" role="region" aria-label="Unsaved copilot settings">
          <span>Unsaved changes{draft.provider !== saved.provider ? `: switch to ${providerName(draft.provider)}` : ""}</span>
          <span className="sp" />
          <button className="ghost small" onClick={() => setDraft(saved)}>
            Undo
          </button>
          <button className="primary small" disabled={busy || draft.model.trim() === "" || maxBad || needsAddress} onClick={() => void submit()}>
            Save
          </button>
        </div>
      )}
      <div className="cs-grp">
        <h2 className="cs-grph">Safety</h2>
        <p className="cs-why">What the copilot (and every other plan source) may do without asking you. Machine motion is always a plan.</p>
        <ApprovalCard mode={settings.approvalMode} />
        <CopilotCodeSection settings={settings} />
      </div>
    </div>
  );
}

/** One provider's line: set up or not, and what it runs. */
function ProviderStatus({ ai, p }: { ai: Ai; p: AiProvider }) {
  const e = ai.providers[p];
  const model = e.resolvedModel ?? (e.model.startsWith(AI_TIER_PREFIX) ? undefined : e.model);
  const viaSub = e.access === "subscription";
  const ready = viaSub ? e.subscription?.found === true && e.subscription.signedIn !== false : p === "custom" ? Boolean(e.baseUrl) : e.keySource !== "none";
  const how = viaSub ? AI_SUBSCRIPTION_LABEL[p] : p === "custom" ? e.baseUrl : e.keySource === "env" ? "key from environment" : "key saved";
  const text = ready ? [how, model ? shortModel(model) : undefined].filter(Boolean).join(" · ") : viaSub ? `${AI_SUBSCRIPTION_LABEL[p] ?? "subscription"}: not signed in` : "not set up";
  return <span className={`cs-pi-s ${ready ? "ok" : ""}`}>{text}</span>;
}

/** The Copilot section's line in the settings list: the model, or a warning. */
export function copilotStatus(settings: PublicSettings | undefined): { text: string; warn: boolean } | undefined {
  if (!settings) return undefined;
  if (settings.ai.access === "subscription") return { text: AI_SUBSCRIPTION_LABEL[settings.ai.provider] ?? "subscription", warn: false };
  if (settings.ai.keySource === "none" && settings.ai.provider !== "custom") return { text: "no key", warn: true };
  return { text: shortModel(settings.ai.resolvedModel ?? settings.ai.model), warn: false };
}

