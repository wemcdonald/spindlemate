import { create } from "zustand";
import { DEFAULT_ROTARY_DIMS, type RotaryDims } from "./bed/rotary.ts";
import type { PartSection } from "./components/part/Overview.tsx";

/**
 * Layout / view state of the workspace shell (not machine state). Persisted bits go through
 * `persist()` with try/catch: storage can be missing or throw (private windows, previews).
 */

export type PaneId = "instrument" | "bed" | "copilot" | "other";
export type OtherTab = "files" | "console" | "journal" | "tools" | "probe" | "camera" | "part";
/** Sections of the Settings page (its own page since 2026-12-02, from the gear in the top bar). */
export type SettingsSection = "copilot" | "machine" | "tools" | "safety" | "rotary" | "camera" | "features" | "notifications" | "access";
export type MobileTab = "machine" | "bed" | "copilot" | "more";
export type ThemeChoice = "light" | "dark" | "system";
export type BedView = "top" | "front" | "3d";
export type LayerId = "stock" | "plan" | "toolpath" | "origins" | "probe" | "limits" | "model";

/** Side tabs, in strip order. All of them sit on the strip (no "More" menu since 2026-12-08). */
export const CORE_TABS: readonly OtherTab[] = ["files", "console", "journal", "tools", "probe", "camera"];
/** Every side tab. "part" only shows while a Part is open, and then it comes first. */
export const OTHER_TABS: readonly OtherTab[] = ["part", ...CORE_TABS];
export const TAB_LABEL: Record<OtherTab, string> = {
  files: "Files",
  console: "Console",
  journal: "Journal",
  tools: "Tools",
  probe: "Probe",
  camera: "Camera",
  part: "Part",
};

/**
 * Tabs the strip shows: every tool, with Part first while one is open (first, so a narrow column
 * never scrolls it out of sight).
 */
export function stripTabs(partOpen: boolean): OtherTab[] {
  return partOpen ? ["part", ...CORE_TABS] : [...CORE_TABS];
}

/** Every tab that can be shown right now. Same as the strip. */
export function availableTabs(partOpen: boolean): OtherTab[] {
  return stripTabs(partOpen);
}

/** The tab actually shown: a saved "part" tab falls back to Files while no Part is open. */
export function visibleTab(tab: OtherTab, partOpen: boolean): OtherTab {
  return tab === "part" && !partOpen ? "files" : tab;
}

/** Pane sizes, which panes are collapsed to peek rails, and the side tab. Remembered per browser. */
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

export const DEFAULT_LAYOUT: Layout = { wi: 330, wr: 420, rc: 0.64, peekInstrument: false, peekCopilot: false, peekOther: false, tab: "files", split: undefined };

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
  layout: Layout;
  /** pane enlarged in place; the others are peek rails while set */
  focus: PaneId | undefined;
  mobile: MobileTab;
  /** phone bed sheet expanded to the jog pad */
  sheetOpen: boolean;
  /** plan step hovered on the plan card or the bed (both highlight it) */
  hover: StepRef | undefined;
  /** plan step clicked on the bed: the plan card scrolls to it */
  selected: StepRef | undefined;
  /** Review asked for this plan: its card scrolls its Run button into view, then clears this. */
  shownPlan: string | undefined;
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
  /** The Settings page is showing (in place of the panes; the top bar and STOP stay). */
  settingsOpen: boolean;
  /** Its section; undefined: the first one (desktop) or the list of sections (phone). */
  settingsSection: SettingsSection | undefined;
}

const KEY = "z1.ui.v1";

export interface Persisted {
  theme: ThemeChoice;
  layout: Layout;
  bedView: BedView;
  layers: Record<LayerId, boolean>;
  rotaryManual: boolean | undefined;
  rotaryDims: RotaryDims;
}

const DEFAULT_LAYERS: Record<LayerId, boolean> = { stock: true, plan: true, toolpath: true, origins: true, probe: true, limits: true, model: true };

// --- saved-state migration (pure, unit-tested) ---

/**
 * Saves from when there were layout presets (Operate / Prepare / Review; before that run, plan,
 * setup, inspect) keep a layout per preset: the one that was in use becomes the layout.
 */
const OLD_PRESETS: Record<string, string> = { plan: "operate", run: "operate", setup: "prepare", inspect: "review" };
/** Tabs that were folded into the Part view. */
const OLD_TABS: Record<string, OtherTab> = { setup: "part", run: "part" };

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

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

/** The saved layout: `layout`, or from an older save the layout of the preset that was in use. */
export function migrateSavedLayout(v: Record<string, unknown>): Layout {
  if (isObj(v["layout"])) return migrateLayout(DEFAULT_LAYOUT, v["layout"]);
  const layouts = v["layouts"];
  if (!isObj(layouts)) return DEFAULT_LAYOUT;
  const preset = typeof v["preset"] === "string" ? v["preset"] : "operate";
  const now = OLD_PRESETS[preset] ?? preset;
  const olds = Object.keys(OLD_PRESETS).filter((k) => OLD_PRESETS[k] === now);
  for (const k of [now, preset, ...olds]) {
    const l = layouts[k];
    if (isObj(l)) return migrateLayout(DEFAULT_LAYOUT, l);
  }
  return DEFAULT_LAYOUT;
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
    layout: migrateSavedLayout(v),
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
  shownPlan: undefined,
  paletteOpen: false,
  copilotUnread: false,
  journalQuery: "",
  tabletInstrumentOpen: false,
  bedModelPick: undefined,
  partDrawer: false,
  conceptOpen: false,
  sheet: undefined,
  partSection: undefined,
  settingsOpen: false,
  settingsSection: undefined,
}));

useUi.subscribe((s, prev) => {
  if (
    s.theme === prev.theme &&
    s.layout === prev.layout &&
    s.bedView === prev.bedView &&
    s.layers === prev.layers &&
    s.rotaryManual === prev.rotaryManual &&
    s.rotaryDims === prev.rotaryDims
  )
    return;
  try {
    const p: Persisted = { theme: s.theme, layout: s.layout, bedView: s.bedView, layers: s.layers, rotaryManual: s.rotaryManual, rotaryDims: s.rotaryDims };
    localStorage.setItem(KEY, JSON.stringify(p));
  } catch {
    /* storage unavailable: layout just isn't remembered */
  }
});

// --- actions ---

export function currentLayout(): Layout {
  return useUi.getState().layout;
}

export function patchLayout(p: Partial<Layout>): void {
  useUi.setState((s) => ({ layout: { ...s.layout, ...p } }));
}

export function resetLayout(): void {
  useUi.setState({ focus: undefined, layout: DEFAULT_LAYOUT });
}

export function toggleFocus(pane: PaneId): void {
  useUi.setState((s) => ({ focus: s.focus === pane ? undefined : pane }));
}

/** Show an Other tab: un-peek Other, leave focus if another pane hides it, switch the phone to More. */
export function openTab(tab: OtherTab): void {
  useUi.setState((s) => {
    const l = s.layout;
    const inSplit = l.split === tab;
    const layout: Layout = { ...l, peekOther: false, tab: inSplit ? l.tab : tab };
    return {
      layout,
      focus: s.focus === undefined || s.focus === "other" ? s.focus : undefined,
      mobile: "more",
    };
  });
}

/** Un-peek and reveal a pane (and on the phone, switch to it). */
export function revealPane(pane: PaneId): void {
  useUi.setState((s) => {
    const l = s.layout;
    const layout: Layout = {
      ...l,
      peekInstrument: pane === "instrument" ? false : l.peekInstrument,
      peekCopilot: pane === "copilot" ? false : l.peekCopilot,
      peekOther: pane === "other" ? false : l.peekOther,
    };
    const mobile: MobileTab = pane === "instrument" ? "machine" : pane === "other" ? "more" : pane;
    return {
      tabletInstrumentOpen: pane === "instrument" ? true : s.tabletInstrumentOpen,
      layout,
      focus: s.focus === pane || s.focus === undefined ? s.focus : undefined,
      mobile,
      copilotUnread: pane === "copilot" ? false : s.copilotUnread,
    };
  });
}

/** Open the Settings page, at a section (phone: undefined shows the list). */
export function openSettings(section?: SettingsSection): void {
  useUi.setState({ settingsOpen: true, settingsSection: section, paletteOpen: false });
}

export function closeSettings(): void {
  useUi.setState({ settingsOpen: false });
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

/** Show a plan's card with its Run button, wherever the app is now (Review, a tapped notification). */
export function showPlan(planId: string): void {
  useUi.setState({ settingsOpen: false, paletteOpen: false, selected: undefined, shownPlan: planId });
  revealPane("copilot");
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
