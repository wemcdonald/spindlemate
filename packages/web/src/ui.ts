import { create } from "zustand";
import { DEFAULT_ROTARY_DIMS, type RotaryDims } from "./bed/rotary.ts";
import type { PartSection } from "./components/part/Overview.tsx";

/**
 * Layout / view state of the workspace shell (not machine state). Persisted bits go through
 * `persist()` with try/catch: storage can be missing or throw (private windows, previews).
 */

export type PaneId = "instrument" | "bed" | "copilot" | "other";
export type PresetId = "operate" | "prepare" | "review";
export type OtherTab = "files" | "console" | "journal" | "probe" | "camera" | "settings" | "part";
export type MobileTab = "machine" | "bed" | "copilot" | "more";
export type ThemeChoice = "light" | "dark" | "system";
export type BedView = "top" | "front" | "3d";
export type LayerId = "stock" | "plan" | "toolpath" | "origins" | "probe" | "limits" | "model";

export const PRESETS: readonly PresetId[] = ["operate", "prepare", "review"];
export const PRESET_LABEL: Record<PresetId, string> = { operate: "Operate", prepare: "Prepare", review: "Review" };
export const PRESET_HINT: Record<PresetId, string> = {
  operate: "Jog, run files and work with the copilot",
  prepare: "Set up stock and zeros: a wider Instrument and the Probe tab",
  review: "Read back what happened: a wide side column with the Journal",
};

/** Side tabs always on the strip. */
export const CORE_TABS: readonly OtherTab[] = ["files", "console", "journal"];
/** Side tabs under "More". */
export const MORE_TABS: readonly OtherTab[] = ["probe", "camera", "settings"];
/** Every side tab. "part" only shows while a Part is open. */
export const OTHER_TABS: readonly OtherTab[] = [...CORE_TABS, "part", ...MORE_TABS];
export const TAB_LABEL: Record<OtherTab, string> = {
  files: "Files",
  console: "Console",
  journal: "Journal",
  probe: "Probe",
  camera: "Camera",
  settings: "Settings",
  part: "Part",
};

/** Tabs the strip shows: the core ones, plus Part while one is open. */
export function stripTabs(partOpen: boolean): OtherTab[] {
  return partOpen ? [...CORE_TABS, "part"] : [...CORE_TABS];
}

/** Every tab that can be shown right now (phone More lists them all). */
export function availableTabs(partOpen: boolean): OtherTab[] {
  return [...stripTabs(partOpen), ...MORE_TABS];
}

/** The tab actually shown: a saved "part" tab falls back to Files while no Part is open. */
export function visibleTab(tab: OtherTab, partOpen: boolean): OtherTab {
  return tab === "part" && !partOpen ? "files" : tab;
}

/** Sizes and which panes are collapsed to peek rails, per preset. */
export interface Layout {
  /** Instrument width, px */
  wi: number;
  /** right column (Copilot over Other) width, px */
  wr: number;
  /** Copilot's share of the right column height, 0..1 */
  rc: number;
  peekInstrument: boolean;
  peekCopilot: boolean;
  peekOther: boolean;
  tab: OtherTab;
  /** second Other tab shown side by side (wide screens) */
  split: OtherTab | undefined;
}

export const DEFAULT_LAYOUTS: Record<PresetId, Layout> = {
  operate: { wi: 330, wr: 420, rc: 0.64, peekInstrument: false, peekCopilot: false, peekOther: false, tab: "files", split: undefined },
  prepare: { wi: 380, wr: 420, rc: 0.45, peekInstrument: false, peekCopilot: false, peekOther: false, tab: "probe", split: undefined },
  review: { wi: 330, wr: 640, rc: 0.36, peekInstrument: true, peekCopilot: false, peekOther: false, tab: "journal", split: undefined },
};

export const LIMITS = { wiMin: 260, wiMax: 640, wrMin: 300, wrMax: 1100, bedMin: 240, rcMin: 0.15, rcMax: 0.85 };

/** Where a requested draft comes from: a Part's files, or the session in the journal. */
export type DraftSource = "repo" | "session";

export type SheetState = { kind: "draft"; draftId: string } | { kind: "drafting"; source: DraftSource };

export interface StepRef {
  planId: string;
  step: number;
}

export interface UiLayoutState {
  theme: ThemeChoice;
  preset: PresetId;
  layouts: Record<PresetId, Layout>;
  /** pane enlarged in place; the others are peek rails while set */
  focus: PaneId | undefined;
  mobile: MobileTab;
  /** phone bed sheet expanded to the jog pad */
  sheetOpen: boolean;
  /** plan step hovered on the plan card or the bed (both highlight it) */
  hover: StepRef | undefined;
  /** plan step clicked on the bed: the plan card scrolls to it */
  selected: StepRef | undefined;
  paletteOpen: boolean;
  bedView: BedView;
  layers: Record<LayerId, boolean>;
  /** Copilot got a message while collapsed / not visible */
  copilotUnread: boolean;
  /** journal search pre-filled by another view (palette, "show in journal") */
  journalQuery: string;
  /** tablet width: Instrument is a peek rail unless opened this session */
  tabletInstrumentOpen: boolean;
  /** "4th axis" chip: true/false forces the rotary on/off; undefined = automatic (persisted per browser) */
  rotaryManual: boolean | undefined;
  /** rotary module sizes and fallback positions (Settings → Machine, persisted per browser) */
  rotaryDims: RotaryDims;
  /** Part tab "show on bed": which model file the bed shows for a part (file undefined = none); undefined = automatic */
  bedModelPick: { partId: string; file: string | undefined } | undefined;
  /** Job strip expanded into the Part drawer over the bed (M2). */
  partDrawer: boolean;
  /** "How Parts work" concept card open. */
  conceptOpen: boolean;
  /**
   * Full-height sheet over Instrument + Bed (Copilot stays visible): draft review (M3/M4), or the
   * wait for a draft that was asked for ("drafting": reading the repo / the session).
   */
  sheet: SheetState | undefined;
  /** A section the Part view should show next (`n` changes on every request). */
  partSection: { section: PartSection; n: number } | undefined;
}

const KEY = "z1.ui.v1";

export interface Persisted {
  theme: ThemeChoice;
  preset: PresetId;
  layouts: Record<PresetId, Layout>;
  bedView: BedView;
  layers: Record<LayerId, boolean>;
  rotaryManual: boolean | undefined;
  rotaryDims: RotaryDims;
}

const DEFAULT_LAYERS: Record<LayerId, boolean> = { stock: true, plan: true, toolpath: true, origins: true, probe: true, limits: true, model: true };

// --- saved-state migration (pure, unit-tested) ---

/** Presets before the Operate / Prepare / Review rename. In order of preference when two map to one. */
const OLD_PRESETS: Record<string, PresetId> = { plan: "operate", run: "operate", setup: "prepare", inspect: "review" };
/** Tabs that were folded into the Part view. */
const OLD_TABS: Record<string, OtherTab> = { setup: "part", run: "part" };

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function migratePreset(v: unknown): PresetId {
  if (typeof v !== "string") return "operate";
  if ((PRESETS as readonly string[]).includes(v)) return v as PresetId;
  return OLD_PRESETS[v] ?? "operate";
}

/** A saved tab id in today's terms; undefined when it isn't one. */
export function migrateTab(v: unknown): OtherTab | undefined {
  if (typeof v !== "string") return undefined;
  if ((OTHER_TABS as readonly string[]).includes(v)) return v as OtherTab;
  return OLD_TABS[v];
}

function migrateLayout(base: Layout, s: Record<string, unknown>): Layout {
  const out: Layout = { ...base };
  for (const k of ["wi", "wr", "rc"] as const) {
    const v = s[k];
    if (typeof v === "number" && Number.isFinite(v)) out[k] = v;
  }
  for (const k of ["peekInstrument", "peekCopilot", "peekOther"] as const) {
    const v = s[k];
    if (typeof v === "boolean") out[k] = v;
  }
  out.tab = migrateTab(s["tab"]) ?? base.tab;
  const split = migrateTab(s["split"]);
  out.split = split === out.tab ? undefined : split;
  return out;
}

/** Saved layouts keyed by today's presets. Old keys (run/plan/setup/inspect) fill presets that have none. */
export function migrateLayouts(saved: unknown, savedPreset: unknown): Record<PresetId, Layout> {
  const out = { ...DEFAULT_LAYOUTS };
  if (!isObj(saved)) return out;
  for (const p of PRESETS) {
    const cur = saved[p];
    if (isObj(cur)) {
      out[p] = migrateLayout(DEFAULT_LAYOUTS[p], cur);
      continue;
    }
    const olds = Object.keys(OLD_PRESETS).filter((k) => OLD_PRESETS[k] === p && isObj(saved[k]));
    // two old presets became Operate: keep the one that was in use
    const pick = typeof savedPreset === "string" && olds.includes(savedPreset) ? savedPreset : olds[0];
    const old = pick !== undefined ? saved[pick] : undefined;
    if (isObj(old)) out[p] = migrateLayout(DEFAULT_LAYOUTS[p], old);
  }
  return out;
}

function mergeDims(saved: unknown): RotaryDims {
  const out = { ...DEFAULT_ROTARY_DIMS };
  if (!isObj(saved)) return out;
  for (const k of Object.keys(out) as (keyof RotaryDims)[]) {
    const v = saved[k];
    if (typeof v === "number" && Number.isFinite(v)) out[k] = v;
  }
  return out;
}

/** Saved `z1.ui.v1` (any version, possibly junk) → the persisted part of the UI state. */
export function hydrate(raw: unknown): Persisted {
  const v = isObj(raw) ? raw : {};
  const layers = isObj(v["layers"]) ? (v["layers"] as Partial<Record<LayerId, boolean>>) : {};
  return {
    theme: v["theme"] === "light" || v["theme"] === "dark" ? v["theme"] : "system",
    preset: migratePreset(v["preset"]),
    layouts: migrateLayouts(v["layouts"], v["preset"]),
    bedView: v["bedView"] === "front" || v["bedView"] === "3d" ? v["bedView"] : "top",
    layers: { ...DEFAULT_LAYERS, ...layers },
    rotaryManual: typeof v["rotaryManual"] === "boolean" ? v["rotaryManual"] : undefined,
    rotaryDims: mergeDims(v["rotaryDims"]),
  };
}

function load(): unknown {
  try {
    const raw = localStorage.getItem(KEY);
    return raw ? (JSON.parse(raw) as unknown) : undefined;
  } catch {
    return undefined;
  }
}

const saved = hydrate(load());

export const useUi = create<UiLayoutState>(() => ({
  ...saved,
  focus: undefined,
  mobile: "machine",
  sheetOpen: false,
  hover: undefined,
  selected: undefined,
  paletteOpen: false,
  copilotUnread: false,
  journalQuery: "",
  tabletInstrumentOpen: false,
  bedModelPick: undefined,
  partDrawer: false,
  conceptOpen: false,
  sheet: undefined,
  partSection: undefined,
}));

useUi.subscribe((s, prev) => {
  if (
    s.theme === prev.theme &&
    s.preset === prev.preset &&
    s.layouts === prev.layouts &&
    s.bedView === prev.bedView &&
    s.layers === prev.layers &&
    s.rotaryManual === prev.rotaryManual &&
    s.rotaryDims === prev.rotaryDims
  )
    return;
  try {
    const p: Persisted = { theme: s.theme, preset: s.preset, layouts: s.layouts, bedView: s.bedView, layers: s.layers, rotaryManual: s.rotaryManual, rotaryDims: s.rotaryDims };
    localStorage.setItem(KEY, JSON.stringify(p));
  } catch {
    /* storage unavailable: layout just isn't remembered */
  }
});

// --- actions ---

export function currentLayout(): Layout {
  const s = useUi.getState();
  return s.layouts[s.preset];
}

export function patchLayout(p: Partial<Layout>): void {
  useUi.setState((s) => ({ layouts: { ...s.layouts, [s.preset]: { ...s.layouts[s.preset], ...p } } }));
}

export function applyPreset(preset: PresetId): void {
  useUi.setState({ preset, focus: undefined });
}

export function resetPreset(): void {
  useUi.setState((s) => ({ focus: undefined, layouts: { ...s.layouts, [s.preset]: DEFAULT_LAYOUTS[s.preset] } }));
}

export function toggleFocus(pane: PaneId): void {
  useUi.setState((s) => ({ focus: s.focus === pane ? undefined : pane }));
}

/** Show an Other tab: un-peek Other, leave focus if another pane hides it, switch the phone to More. */
export function openTab(tab: OtherTab): void {
  useUi.setState((s) => {
    const l = s.layouts[s.preset];
    const inSplit = l.split === tab;
    const layout: Layout = { ...l, peekOther: false, tab: inSplit ? l.tab : tab };
    return {
      layouts: { ...s.layouts, [s.preset]: layout },
      focus: s.focus === undefined || s.focus === "other" ? s.focus : undefined,
      mobile: "more",
    };
  });
}

/** Un-peek and reveal a pane (and on the phone, switch to it). */
export function revealPane(pane: PaneId): void {
  useUi.setState((s) => {
    const l = s.layouts[s.preset];
    const layout: Layout = {
      ...l,
      peekInstrument: pane === "instrument" ? false : l.peekInstrument,
      peekCopilot: pane === "copilot" ? false : l.peekCopilot,
      peekOther: pane === "other" ? false : l.peekOther,
    };
    const mobile: MobileTab = pane === "instrument" ? "machine" : pane === "other" ? "more" : pane;
    return {
      tabletInstrumentOpen: pane === "instrument" ? true : s.tabletInstrumentOpen,
      layouts: { ...s.layouts, [s.preset]: layout },
      focus: s.focus === pane || s.focus === undefined ? s.focus : undefined,
      mobile,
      copilotUnread: pane === "copilot" ? false : s.copilotUnread,
    };
  });
}

export function setTheme(theme: ThemeChoice): void {
  useUi.setState({ theme });
}

export function setHover(ref: StepRef | undefined): void {
  const cur = useUi.getState().hover;
  if (cur?.planId === ref?.planId && cur?.step === ref?.step) return;
  useUi.setState({ hover: ref });
}

export function selectStep(ref: StepRef | undefined): void {
  useUi.setState({ selected: ref });
  if (ref) revealPane("copilot");
}

export const sameStep = (a: StepRef | undefined, planId: string, step: number): boolean => a !== undefined && a.planId === planId && a.step === step;

export function setPartDrawer(open: boolean): void {
  useUi.setState((s) => ({ partDrawer: open, focus: open && s.focus !== "bed" ? undefined : s.focus }));
}

/** Show the open Part: the drawer under the job strip, and on a phone the Part tab. */
export function openPartView(): void {
  setPartDrawer(true);
  if (typeof window !== "undefined" && window.innerWidth < 820) openTab("part");
}

export function openConcept(open = true): void {
  useUi.setState({ conceptOpen: open });
}
/** Open the Part view on a section (after saving a draft: its Steps). */
export function showPartSection(section: PartSection): void {
  useUi.setState((s) => ({ partSection: { section, n: (s.partSection?.n ?? 0) + 1 } }));
  openPartView();
}

/** The sheet while a requested draft is on its way: a skeleton, then the draft or why not. */
export function openDraftingSheet(source: DraftSource): void {
  useUi.setState({ sheet: { kind: "drafting", source }, focus: undefined });
}

/** The draft the sheet shows, if any. */
export function shownDraftId(): string | undefined {
  const s = useUi.getState().sheet;
  return s?.kind === "draft" ? s.draftId : undefined;
}

export function openDraftSheet(draftId: string | undefined): void {
  // the sheet covers Instrument + Bed: drop a focus that would have rails there
  useUi.setState({ sheet: draftId === undefined ? undefined : { kind: "draft", draftId }, ...(draftId !== undefined ? { focus: undefined } : {}) });
}
