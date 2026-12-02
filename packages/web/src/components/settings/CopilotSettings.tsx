import { useEffect, useMemo, useState } from "react";
import { AI_EFFORTS, type AiEffort, type AiModelChoice, type AiModelList, type AiProvider, type AiSettingsInput, type AiTestResult, type ApprovalMode, type PublicSettings } from "@mc/protocol";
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

const PROVIDERS: { id: AiProvider; name: string; what: string }[] = [
  { id: "anthropic", name: "Anthropic", what: "Claude models. Works with every copilot tool." },
  { id: "openai", name: "OpenAI-compatible", what: "OpenAI, or a local server (Ollama, LM Studio) at an address you give under Advanced." },
];

interface Draft {
  provider: AiProvider;
  model: string;
  effort: AiEffort | undefined;
  baseUrl: string;
  fallbacks: boolean;
  maxTokens: string;
}

const draftOf = (ai: Ai): Draft => ({ provider: ai.provider, model: ai.model, effort: ai.effort, baseUrl: ai.baseUrl ?? "", fallbacks: ai.fallbacks, maxTokens: ai.maxTokens === undefined ? "" : String(ai.maxTokens) });
const same = (a: Draft, b: Draft) => JSON.stringify(a) === JSON.stringify(b);

function bodyOf(d: Draft): AiSettingsInput {
  const n = d.maxTokens.trim() === "" ? null : Math.round(Number(d.maxTokens));
  return { provider: d.provider, model: d.model.trim(), baseUrl: d.baseUrl.trim() === "" ? undefined : d.baseUrl.trim(), effort: d.effort ?? null, fallbacks: d.fallbacks, maxTokens: n };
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
      const q = new URLSearchParams({ provider, baseUrl });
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
  const known = models.some((m) => m.id === draft.model);
  const shown = all ? models : models.filter((m) => m.featured || m.id === draft.model);
  const providerName = draft.provider === "anthropic" ? "Anthropic" : "the server";
  return (
    <div className="cs-models" role="radiogroup" aria-label="Model">
      {list?.source === "builtin" && list.error && (
        <p className="cs-note warn">
          Couldn't ask {providerName} for its models: {list.error}
          {models.length ? " These are the models this version knows." : ""}
        </p>
      )}
      {shown.map((m) => (
        <ModelRow key={m.id} m={m} on={m.id === draft.model} pick={() => set({ model: m.id })} />
      ))}
      {!known && draft.model !== "" && !typing && <ModelRow m={{ id: draft.model, name: draft.model, line: undefined, note: list && !loading ? "Typed in; not in the provider's list." : undefined, featured: true, efforts: undefined }} on pick={() => undefined} />}
      {typing && (
        <label className="cs-typed">
          <span className="dim small">Model ID</span>
          <input autoFocus spellCheck={false} autoCapitalize="off" aria-label="Model ID" value={draft.model} placeholder="e.g. claude-opus-5-5" onChange={(e) => set({ model: e.target.value })} />
        </label>
      )}
      <div className="cs-models-foot">
        <span className="faint small">{loading ? "Asking the provider…" : list?.source === "provider" ? `${models.length} model${models.length === 1 ? "" : "s"} from ${providerName}` : ""}</span>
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

function ModelRow({ m, on, pick }: { m: AiModelChoice; on: boolean; pick: () => void }) {
  return (
    <button type="button" role="radio" aria-checked={on} className={`cs-model ${on ? "on" : ""}`} onClick={pick}>
      <span className="cs-radio" aria-hidden="true" />
      <b>{m.name}</b>
      <code className="codetag">{m.id}</code>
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
  const store = async (apiKey: string) => {
    setBusy(true);
    // the saved provider and model, so storing a key doesn't also save an unsaved draft
    const ok = await save("ai", { provider: ai.provider, model: ai.model, baseUrl: ai.baseUrl, apiKey } satisfies AiSettingsInput, apiKey ? "API key" : "API key cleared");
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
  const otherProvider = draft.provider !== ai.provider;
  const envName = draft.provider === "anthropic" ? "ANTHROPIC_API_KEY" : "OPENAI_API_KEY";
  return (
    <section className="cs-card" aria-label="API key">
      <h3>API key</h3>
      <p className="cs-why">Kept on this server. The browser never sees it.</p>
      {otherProvider ? (
        <div className="cs-keyline">
          <span className="cs-keyico none">
            <Icon.info />
          </span>
          <div>
            <b>Save the provider first</b>
            <small>Keys belong to a provider: save the switch to {draft.provider === "anthropic" ? "Anthropic" : "OpenAI-compatible"}, then store its key here.</small>
          </div>
        </div>
      ) : (
        <div className={`cs-keyline ${ai.keySource}`}>
          <span className={`cs-keyico ${ai.keySource}`}>{ai.keySource === "none" ? <Icon.info /> : <Icon.check />}</span>
          <div>
            {ai.keySource === "stored" && (
              <>
                <b>Stored on this server</b>
                <small>Used instead of any key in the server's environment.</small>
              </>
            )}
            {ai.keySource === "env" && (
              <>
                <b>From the server's environment</b>
                <small>
                  <code>{ai.envKey}</code> is set where the server was started. A key stored here would be used instead.
                </small>
              </>
            )}
            {ai.keySource === "none" && (
              <>
                <b>No key found</b>
                <small>
                  Paste one to store it on this server, or set <code>{envName}</code> where the server starts.
                  {ai.provider === "openai" ? " A local server may not need one." : ""}
                </small>
              </>
            )}
          </div>
          <span className="sp" />
          {!entering && (
            <button className="small" onClick={() => setEntering(true)}>
              {ai.keySource === "stored" ? "Replace" : "Store a key here"}
            </button>
          )}
          {!entering && ai.keySource === "stored" && (
            <button className="small danger" disabled={busy} onClick={() => void store("")}>
              Clear
            </button>
          )}
        </div>
      )}
      {entering && !otherProvider && (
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
  const model = list?.models.find((m) => m.id === draft.model);
  const efforts = model?.efforts && model.efforts.length ? model.efforts : AI_EFFORTS;
  const noThinking = draft.provider !== "anthropic" || (model?.efforts !== undefined && model.efforts.length === 0);
  const maxBad = draft.maxTokens.trim() !== "" && !(Number.isInteger(Number(draft.maxTokens)) && Number(draft.maxTokens) >= 1024 && Number(draft.maxTokens) <= 128000);
  const pickProvider = (p: AiProvider) => {
    if (p === draft.provider) return;
    // a model of the other provider makes no sense; the saved one comes back with its provider
    set({ provider: p, model: p === saved.provider ? saved.model : p === "anthropic" ? "claude-opus-5-5" : "", effort: p === "anthropic" ? draft.effort : undefined });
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
          <p className="faint small">{draft.provider !== "anthropic" ? "Anthropic models only." : "This model doesn't take a thinking level."}</p>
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
        <summary>Advanced: server address, refusal fallbacks, reply length</summary>
        <div className="cs-adv-b">
          <label className="field">
            <span className="dim small">Server address</span>
            <input value={draft.baseUrl} placeholder={draft.provider === "openai" ? "e.g. http://localhost:11434/v1" : "Anthropic's default"} spellCheck={false} autoCapitalize="off" onChange={(e) => set({ baseUrl: e.target.value })} />
          </label>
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
          <button className="primary small" disabled={busy || draft.model.trim() === "" || maxBad} onClick={() => void submit()}>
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
  if (settings.ai.keySource === "none" && settings.ai.provider === "anthropic") return { text: "no key", warn: true };
  return { text: shortModel(settings.ai.model), warn: false };
}

