import { useRef, useState, type ReactNode } from "react";
import type { Suggestion } from "@spindlemate/protocol";
import { useProjectStore } from "../../projectStore.ts";
import { useStore } from "../../store.ts";
import { openConcept, openSettings, openTab } from "../../ui.ts";
import { send } from "../../ws.ts";
import { requestDraft } from "../part/draftRequest.ts";
import { Icon } from "./icons.tsx";
import { Popover } from "./Popover.tsx";

type SuggestionAction = Suggestion["actions"][number];

const num = (v: string | number | undefined): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

/** Press a suggestion's button: tell the server which one, then do what its kind says. */
export function actOnSuggestion(s: Suggestion, a: SuggestionAction): void {
  send({ type: "suggestionAct", id: s.id, actionId: a.id });
  // drop it here at once; the server's next `suggestions` list is the source of truth
  useProjectStore.setState((st) => ({ suggestions: st.suggestions.filter((x) => x.id !== s.id) }));
  switch (a.kind) {
    case "draft_session":
      requestDraft({ type: "draftFromSession", from: num(s.context["from"]), to: num(s.context["to"]) });
      return;
    case "draft_part": {
      const partId = s.context["partId"];
      if (typeof partId !== "string") return;
      requestDraft({ type: "draftFromPart", partId });
      return;
    }
    case "open_concept":
      openConcept();
      return;
    case "open_journal":
      openTab("journal");
      return;
    case "dismiss":
    case "never":
      return;
  }
}

/** Suggestions that lead to a Part get a "What's a Part?" link, unless one of their buttons already is. */
function wantsConceptLink(s: Suggestion): boolean {
  return s.actions.some((a) => a.kind === "draft_session" || a.kind === "draft_part") && !s.actions.some((a) => a.kind === "open_concept");
}

/** Body text with `backticked` names set in mono. */
function Body({ text }: { text: string }) {
  const parts = text.split("`");
  const out: ReactNode[] = parts.map((p, i) => (i % 2 === 1 ? <span key={i} className="mono">{p}</span> : p));
  return <p>{out}</p>;
}

function SuggestionCard({ s, more, onDone }: { s: Suggestion; more: number; onDone: () => void }) {
  const link = useStore((st) => st.link);
  const off = link !== "open";
  return (
    <div className="suggest">
      <div className="lbl suggest-k">Suggestion{more > 0 ? ` · ${more} more` : ""}</div>
      <h4>{s.title}</h4>
      <Body text={s.body} />
      <div className="suggest-acts">
        {s.actions.map((a) => (
          <button
            key={a.id}
            className={`small ${a.primary ? "primary" : a.kind === "never" ? "ghost" : ""}`}
            disabled={off}
            title={off ? "Not connected" : a.kind === "never" ? "Stop offering this kind of suggestion (Settings → Features can undo it)" : undefined}
            onClick={() => {
              actOnSuggestion(s, a);
              onDone();
            }}
          >
            {a.label}
          </button>
        ))}
        {wantsConceptLink(s) && (
          <button
            className="small ghost concept-link"
            onClick={() => {
              openConcept();
              onDone();
            }}
          >
            What's a Part?
          </button>
        )}
      </div>
    </div>
  );
}

function NoSuggestions({ onDone }: { onDone: () => void }) {
  return (
    <div className="suggest">
      <div className="lbl suggest-k">Suggestions</div>
      <h4>Nothing to suggest right now</h4>
      <p>When something you do could be saved or automated, for example running the same file twice, an offer shows up here. One at a time, and you can turn them off.</p>
      <div className="suggest-acts">
        <button
          className="small ghost"
          onClick={() => {
            openSettings("features");
            onDone();
          }}
        >
          Settings → Features
        </button>
      </div>
    </div>
  );
}

/** Top-bar lightbulb with a count; its popover shows the newest suggestion. Hidden when suggestions are off. */
/** `onlyWhenAny`: the phone's crowded line shows the bulb only while there's a suggestion. */
export function SuggestionsBulb({ onlyWhenAny }: { onlyWhenAny?: boolean } = {}) {
  const enabled = useStore((s) => s.settings?.features.suggestions !== false);
  const list = useProjectStore((s) => s.suggestions);
  const [open, setOpen] = useState(false);
  const btn = useRef<HTMLButtonElement>(null);
  const top = list[0];
  const n = list.length;
  if (!enabled || (onlyWhenAny && n === 0 && !open)) return null;
  const close = () => setOpen(false);
  return (
    <>
      <button
        ref={btn}
        className={`iconbtn bulb ${n > 0 ? "has" : ""}`}
        aria-label={n > 0 ? `Suggestions (${n})` : "Suggestions (none)"}
        aria-haspopup="dialog"
        aria-expanded={open}
        title={n > 0 ? (top?.title ?? "Suggestions") : "No suggestions right now"}
        onClick={() => setOpen(!open)}
      >
        <Icon.light />
        {n > 0 && <span className="badge">{n}</span>}
      </button>
      <Popover anchor={btn} open={open} onClose={close} label="Suggestion" className="suggest-pop" arrow>
        {top ? <SuggestionCard s={top} more={n - 1} onDone={close} /> : <NoSuggestions onDone={close} />}
      </Popover>
    </>
  );
}
