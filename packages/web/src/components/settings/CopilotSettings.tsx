import { useEffect, useMemo, useState } from "react";
import { AI_EFFORTS, AI_TIER_PREFIX, type AiEffort, type AiModelChoice, type AiModelList, type AiProvider, type AiSettingsInput, type AiTestResult, type ApprovalMode, type PublicSettings } from "@mc/protocol";
import { api, errorMessage } from "../../api.ts";
import { Icon } from "../shell/icons.tsx";
import { MODES, save } from "./sections.tsx";

/**
 * Settings → Copilot: provider, model (from the provider's own list), thinking, the API key (where
 * it comes from; never shown), a connection test, and advanced fields. Provider, model, thinking
 * and advanced are a draft with Save / Undo; the key saves at once. How plans are approved is under
 * Safety: it applies to every plan, not only the copilot's.
 */

type Ai = PublicSettings["ai"];

const EFFORT_LABEL: Record<AiEffort, string> = { low: "Low", medium: "Medium", high: "High", xhigh: "Extra high", max: "Max" };

const PROVIDERS: { id: AiProvider; name: string; what: string; env: string | undefined }[] = [
  { id: "anthropic", name: "Anthropic", what: "Claude models. Works with every copilot tool.", env: "ANTHROPIC_API_KEY" },
  { id: "openai", name: "OpenAI", what: "GPT models, through OpenAI's Responses API.", env: "OPENAI_API_KEY" },
  { id: "google", name: "Google", what: "Gemini models.", env: "GEMINI_API_KEY" },
  { id: "xai", name: "xAI", what: "Grok models.", env: "XAI_API_KEY" },
  { id: "openrouter", name: "OpenRouter", what: "Many providers' models through one key. Only models that take tools are listed.", env: "OPENROUTER_API_KEY" },
  { id: "custom", name: "Custom", what: "Any OpenAI-compatible server (Ollama, LM Studio, vLLM) at an address you give.", env: undefined },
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
  model: string;
  effort: AiEffort | undefined;
  baseUrl: string;
  fallbacks: boolean;
  maxTokens: string;
}

/** A provider's saved settings as a draft (each provider keeps its own). */
const draftFor = (ai: Ai, p: AiProvider): Draft => {
  const e = ai.providers[p];
  return { provider: p, model: e.model, effort: e.effort, baseUrl: e.baseUrl ?? "", fallbacks: e.fallbacks, maxTokens: e.maxTokens === undefined ? "" : String(e.maxTokens) };
};
const draftOf = (ai: Ai): Draft => draftFor(ai, ai.provider);
const same = (a: Draft, b: Draft) => JSON.stringify(a) === JSON.stringify(b);

function bodyOf(d: Draft): AiSettingsInput {
  const n = d.maxTokens.trim() === "" ? null : Math.round(Number(d.maxTokens));
  return { provider: d.provider, model: d.model.trim(), baseUrl: d.baseUrl.trim(), effort: d.effort ?? null, fallbacks: d.fallbacks, maxTokens: n };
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
  const [all, setAll] = useState(false);
  const [typing, setTyping] = useState(false);
  const models = list?.models ?? [];
  const tiers = list?.tiers ?? [];
  const known = models.some((m) => m.id === draft.model) || tiers.some((t) => t.ref === draft.model);
  // with tiers to follow, the single models wait behind "Show all"
  const shown = all ? models : models.filter((m) => m.id === draft.model || (tiers.length === 0 && m.featured));
  const asked = draft.provider === "custom" ? "the server" : providerName(draft.provider);
  return (
    <div className="cs-models" role="radiogroup" aria-label="Model">
      {list?.source === "builtin" && list.error && (
        <p className="cs-note warn">
          Couldn't ask {asked} for its models: {list.error}
          {models.length ? " These are the models this version knows." : ""}
        </p>
      )}
      {list?.source === "cache" && list.error && <p className="cs-note warn">Couldn't ask {asked} again: {list.error} This is its list from before.</p>}
      {tiers.map((t) => (
        <ModelRow
          key={t.ref}
          m={{ id: t.ref, name: `Newest ${t.label}${t.name ? ` (now ${t.name})` : ""}`, line: undefined, note: undefined, featured: true, efforts: undefined, tier: t.tier, created: undefined }}
          code={t.model}
          on={t.ref === draft.model}
          pick={() => set({ model: t.ref })}
        />
      ))}
      {shown.map((m) => (
        <ModelRow key={m.id} m={m} on={m.id === draft.model} pick={() => set({ model: m.id })} />
      ))}
      {!known && draft.model !== "" && !typing && (
        <ModelRow m={{ id: draft.model, name: draft.model, line: undefined, note: list && !loading ? "Typed in; not in the provider's list." : undefined, featured: true, efforts: undefined, tier: undefined, created: undefined }} on pick={() => undefined} />
      )}
      {typing && (
        <label className="cs-typed">
          <span className="dim small">Model ID</span>
          <input autoFocus spellCheck={false} autoCapitalize="off" aria-label="Model ID" value={draft.model} placeholder="e.g. claude-opus-5-5" onChange={(e) => set({ model: e.target.value })} />
        </label>
      )}
      <div className="cs-models-foot">
        <span className="faint small">{loading ? "Asking the provider…" : list && list.source !== "builtin" ? `${models.length} model${models.length === 1 ? "" : "s"} from ${asked}` : ""}</span>
        <span className="sp" />
        {models.length > shown.length && !all && (
          <button className="ghost small" onClick={() => setAll(true)}>
            Show all ({models.length})
          </button>
        )}
        {all && (
          <button className="ghost small" onClick={() => setAll(false)}>
            Show fewer
          </button>
        )}
        <button className="ghost small" onClick={refresh} title="Ask the provider again">
          Refresh
        </button>
        <button className="ghost small" aria-pressed={typing} onClick={() => setTyping(!typing)}>
          {typing ? "Done" : "Type a model ID"}
        </button>
      </div>
    </div>
  );
}

function ModelRow({ m, on, pick, code }: { m: AiModelChoice; on: boolean; pick: () => void; code?: string | undefined }) {
  const tag = m.id.startsWith(AI_TIER_PREFIX) ? code : m.id;
  return (
    <button type="button" role="radio" aria-checked={on} className={`cs-model ${on ? "on" : ""}`} onClick={pick}>
      <span className="cs-radio" aria-hidden="true" />
      <b>{m.name}</b>
      {tag && <code className="codetag">{tag}</code>}
      {m.note && <span className="cs-model-d">{m.note}</span>}
    </button>
  );
}

function KeyCard({ ai, draft }: { ai: Ai; draft: Draft }) {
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
  return (
    <section className="cs-card" aria-label="API key">
      <h3>API key</h3>
      <p className="cs-why">
        {providerName(draft.provider)}'s key. Kept on this server. The browser never sees it.
      </p>
      <div className={`cs-keyline ${p.keySource}`}>
        <span className={`cs-keyico ${p.keySource}`}>{p.keySource === "none" ? <Icon.info /> : <Icon.check />}</span>
        <div>
          {p.keySource === "stored" && (
            <>
              <b>Stored on this server</b>
              <small>Used instead of any key in the server's environment.</small>
            </>
          )}
          {p.keySource === "env" && (
            <>
              <b>From the server's environment</b>
              <small>
                <code>{p.envKey}</code> is set where the server was started. A key stored here would be used instead.
              </small>
            </>
          )}
          {p.keySource === "none" && (
            <>
              <b>No key found</b>
              <small>
                {envName ? (
                  <>
                    Paste one to store it on this server, or set <code>{envName}</code> where the server starts.
                  </>
                ) : (
                  "Paste one to store it on this server. A local server may not need one."
                )}
              </small>
            </>
          )}
        </div>
        <span className="sp" />
        {!entering && (
          <button className="small" onClick={() => setEntering(true)}>
            {p.keySource === "stored" ? "Replace" : "Store a key here"}
          </button>
        )}
        {!entering && p.keySource === "stored" && (
          <button className="small danger" disabled={busy} onClick={() => void store("")}>
            Clear
          </button>
        )}
      </div>
      {entering && (
        <div className="cs-keyentry">
          <input type="password" autoComplete="off" autoFocus aria-label="API key" placeholder="Paste the key" value={key} onChange={(e) => setKey(e.target.value)} />
          <button className="primary small" disabled={busy || key.trim() === ""} onClick={() => void store(key.trim())}>
            Save key
          </button>
          <button className="ghost small" onClick={() => (setEntering(false), setKey(""))}>
            Cancel
          </button>
        </div>
      )}
      <div className="cs-test">
        <button className="small" disabled={testing || draft.model.trim() === ""} onClick={() => void runTest()} title="One short request with the settings on this page (saved or not)">
          {testing ? "Testing…" : "Test the connection"}
        </button>
        {test?.ok && (
          <span className="cs-ok" role="status">
            <Icon.check /> {test.model} answered in {(test.ms / 1000).toFixed(1)} s{test.reply ? `: “${test.reply}”` : ""}
          </span>
        )}
        {test && !test.ok && (
          <span className="cs-bad" role="status">
            Didn't work: {test.error}
          </span>
        )}
      </div>
    </section>
  );
}

/** Settings → Safety: what any plan (copilot, MCP client, routine, run step) asks before it moves the machine. */
export function ApprovalCard({ mode }: { mode: ApprovalMode }) {
  const [busy, setBusy] = useState(false);
  const pick = async (m: ApprovalMode) => {
    setBusy(true);
    await save("approvalMode", { value: m }, "Plan approval");
    setBusy(false);
  };
  return (
    <section className="cs-card" aria-label="Approving plans">
      <h3>Approving plans</h3>
      <p className="cs-why">What you approve before a plan moves the machine. Every plan: the copilot's, an MCP client's, routines and run steps. The kinds of step below still ask on their own.</p>
      <div className="cs-modes" role="radiogroup" aria-label="Approving plans">
        {MODES.map(([m, label, hint]) => (
          <button key={m} type="button" role="radio" aria-checked={mode === m} disabled={busy} className={`cs-mode ${mode === m ? "on" : ""}`} onClick={() => void pick(m)}>
            <span className="cs-radio" aria-hidden="true" />
            {label}
            <span className="dim small"> · {hint}</span>
          </button>
        ))}
      </div>
    </section>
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
  return (
    <div className="cs">
      <section className="cs-card" aria-label="Provider">
        <h3>Provider</h3>
        <p className="cs-why">Who runs the model.</p>
        <div className="cs-prov" role="radiogroup" aria-label="Provider">
          {PROVIDERS.map((p) => (
            <button key={p.id} type="button" role="radio" aria-checked={draft.provider === p.id} className={`cs-opt ${draft.provider === p.id ? "on" : ""}`} onClick={() => pickProvider(p.id)}>
              <b>
                <span className="cs-radio" aria-hidden="true" />
                {p.name}
              </b>
              <span>{p.what}</span>
            </button>
          ))}
        </div>
        {draft.provider === "custom" && (
          <label className="field">
            <span className="dim small">Server address</span>
            <input value={draft.baseUrl} placeholder="e.g. http://localhost:11434/v1" spellCheck={false} autoCapitalize="off" aria-invalid={needsAddress} onChange={(e) => set({ baseUrl: e.target.value })} />
          </label>
        )}
      </section>
      <section className="cs-card" aria-label="Model">
        <h3>Model</h3>
        <p className="cs-why">Which model answers. A change applies from the copilot's next reply; a different provider starts a new conversation.</p>
        <ModelPicker draft={draft} set={set} list={list} loading={loading} refresh={refresh} />
      </section>
      <section className="cs-card" aria-label="Thinking">
        <h3>Thinking</h3>
        <p className="cs-why">How long it thinks before answering. More is slower and costs more.</p>
        {noThinking ? (
          <p className="faint small">{draft.provider === "custom" ? "Not sent to custom servers." : "This model doesn't take a thinking level."}</p>
        ) : (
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
        )}
      </section>
      <details className="cs-adv">
        <summary>Advanced: {draft.provider === "custom" ? "" : "server address, "}{draft.provider === "anthropic" ? "refusal fallbacks, " : ""}reply length</summary>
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
      {dirty && (
        <div className="cs-savebar" role="region" aria-label="Unsaved copilot settings">
          <span>Unsaved changes</span>
          <span className="sp" />
          <button className="ghost small" onClick={() => setDraft(saved)}>
            Undo
          </button>
          <button className="primary small" disabled={busy || draft.model.trim() === "" || maxBad || needsAddress} onClick={() => void submit()}>
            Save
          </button>
        </div>
      )}
      <KeyCard ai={ai} draft={draft} />
    </div>
  );
}

/** The Copilot section's line in the settings list: the model, or a warning. */
export function copilotStatus(settings: PublicSettings | undefined): { text: string; warn: boolean } | undefined {
  if (!settings) return undefined;
  if (settings.ai.keySource === "none" && settings.ai.provider !== "custom") return { text: "no key", warn: true };
  return { text: shortModel(settings.ai.resolvedModel ?? settings.ai.model), warn: false };
}

