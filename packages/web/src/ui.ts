import { create } from "zustand";
import { DEFAULT_ROTARY_DIMS, type RotaryDims } from "./bed/rotary.ts";

/**
 * Layout / view state of the workspace shell (not machine state). Persisted bits go through
 * `persist()` with try/catch: storage can be missing or throw (private windows, previews).
 */

export type PaneId = "instrument" | "bed" | "copilot" | "other";
export type PresetId = "run" | "plan" | "setup" | "inspect";
export type OtherTab = "journal" | "console" | "files" | "probe" | "camera" | "setup" | "run" | "part" | "settings";
export type MobileTab = "machine" | "bed" | "copilot" | "more";
export type ThemeChoice = "light" | "dark" | "system";
export type BedView = "top" | "front" | "3d";
export type LayerId = "stock" | "plan" | "toolpath" | "origins" | "probe" | "limits" | "model";

export const PRESETS: readonly PresetId[] = ["run", "plan", "setup", "inspect"];
export const PRESET_LABEL: Record<PresetId, string> = { run: "Run", plan: "Plan", setup: "Setup", inspect: "Inspect" };

export const OTHER_TABS: readonly OtherTab[] = ["journal", "console", "files", "probe", "camera", "setup", "run", "part", "settings"];
export const TAB_LABEL: Record<OtherTab, string> = {
  journal: "Journal",
  console: "Console",
  files: "Files",
  probe: "Probe",
  camera: "Camera",
  setup: "Setup",
  run: "Run",
  part: "Part",
  settings: "Settings",
};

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
  run: { wi: 330, wr: 400, rc: 0.45, peekInstrument: false, peekCopilot: false, peekOther: false, tab: "camera", split: undefined },
  plan: { wi: 330, wr: 480, rc: 0.7, peekInstrument: false, peekCopilot: false, peekOther: false, tab: "journal", split: undefined },
  setup: { wi: 380, wr: 420, rc: 0.45, peekInstrument: false, peekCopilot: false, peekOther: false, tab: "probe", split: undefined },
  inspect: { wi: 330, wr: 640, rc: 0.36, peekInstrument: true, peekCopilot: false, peekOther: false, tab: "journal", split: undefined },
};

export const LIMITS = { wiMin: 260, wiMax: 640, wrMin: 300, wrMax: 1100, bedMin: 240, rcMin: 0.15, rcMax: 0.85 };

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
  /** Full-height sheet over Instrument + Bed (Copilot stays visible): draft review (M3/M4). */
  sheet: { kind: "draft"; draftId: string } | undefined;
}

const KEY = "z1.ui.v1";

interface Persisted {
  theme: ThemeChoice;
  preset: PresetId;
  layouts: Record<PresetId, Layout>;
  bedView: BedView;
  layers: Record<LayerId, boolean>;
  rotaryManual: boolean | undefined;
  rotaryDims: RotaryDims;
}

const DEFAULT_LAYERS: Record<LayerId, boolean> = { stock: true, plan: true, toolpath: true, origins: true, probe: true, limits: true, model: true };

function mergeDims(saved: Partial<RotaryDims> | undefined): RotaryDims {
  const out = { ...DEFAULT_ROTARY_DIMS };
  if (!saved || typeof saved !== "object") return out;
  for (const k of Object.keys(out) as (keyof RotaryDims)[]) {
    const v = saved[k];
    if (typeof v === "number" && Number.isFinite(v)) out[k] = v;
  }
  return out;
}

function load(): Partial<Persisted> {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return {};
    const v = JSON.parse(raw) as Partial<Persisted>;
    return typeof v === "object" && v !== null ? v : {};
  } catch {
    return {};
  }
}

function mergeLayouts(saved: Partial<Record<PresetId, Partial<Layout>>> | undefined): Record<PresetId, Layout> {
  const out = { ...DEFAULT_LAYOUTS };
  if (!saved) return out;
  for (const p of PRESETS) {
    const s = saved[p];
    if (s && typeof s === "object") out[p] = { ...DEFAULT_LAYOUTS[p], ...s };
  }
  return out;
}

const saved = load();

export const useUi = create<UiLayoutState>(() => ({
  theme: saved.theme === "light" || saved.theme === "dark" ? saved.theme : "system",
  preset: saved.preset && PRESETS.includes(saved.preset) ? saved.preset : "plan",
  layouts: mergeLayouts(saved.layouts),
  focus: undefined,
  mobile: "machine",
  sheetOpen: false,
  hover: undefined,
  selected: undefined,
  paletteOpen: false,
  bedView: saved.bedView === "front" || saved.bedView === "3d" ? saved.bedView : "top",
  layers: { ...DEFAULT_LAYERS, ...(saved.layers ?? {}) },
  copilotUnread: false,
  journalQuery: "",
  tabletInstrumentOpen: false,
  rotaryManual: typeof saved.rotaryManual === "boolean" ? saved.rotaryManual : undefined,
  rotaryDims: mergeDims(saved.rotaryDims),
  bedModelPick: undefined,
  partDrawer: false,
  conceptOpen: false,
  sheet: undefined,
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
  useUi.setState({ partDrawer: open });
}
export function openConcept(open = true): void {
  useUi.setState({ conceptOpen: open });
}
export function openDraftSheet(draftId: string | undefined): void {
  useUi.setState({ sheet: draftId === undefined ? undefined : { kind: "draft", draftId } });
}
