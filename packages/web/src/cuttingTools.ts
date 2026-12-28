import { create } from "zustand";
import { toolStock, type CatalogView, type CuttingData, type CuttingTool, type CuttingToolCreate, type CuttingToolPatch, type GcodeTool, type ToolStock } from "@spindlemate/protocol";
import { api, errorMessage } from "./api.ts";
import { addToast } from "./store.ts";

/**
 * Will's cutting-tool inventory in the browser: the list arrives over the socket (`cuttingTools`,
 * on connect and after every change); changes go over HTTP. Makera's catalog loads on demand.
 */
interface CuttingToolsState {
  /** undefined until the server sends the list. */
  tools: CuttingTool[] | undefined;
  catalog: CatalogView | undefined;
  /** The add dialog: closed, picking from the catalog, or typing a custom tool. */
  adding: "catalog" | "custom" | undefined;
}

export const useCuttingTools = create<CuttingToolsState>(() => ({ tools: undefined, catalog: undefined, adding: undefined }));

export function setCuttingTools(tools: CuttingTool[]): void {
  useCuttingTools.setState({ tools });
}

export function openAddTool(mode: "catalog" | "custom" = "catalog"): void {
  useCuttingTools.setState({ adding: mode });
  if (mode === "catalog") void loadCatalog();
}

export function closeAddTool(): void {
  useCuttingTools.setState({ adding: undefined });
}

export async function loadCatalog(force = false): Promise<void> {
  if (useCuttingTools.getState().catalog && !force) return;
  try {
    useCuttingTools.setState({ catalog: await api<CatalogView>("GET", "/api/cutting-tools/catalog") });
  } catch (e) {
    useCuttingTools.setState({ catalog: { available: false, source: errorMessage(e), cutters: [] } });
  }
}

export function cuttingData(catalogId: string): Promise<CuttingData[]> {
  return api<CuttingData[]>("GET", `/api/cutting-tools/catalog/${encodeURIComponent(catalogId)}/data`);
}

export async function addTool(input: CuttingToolCreate): Promise<CuttingTool | undefined> {
  try {
    const t = await api<CuttingTool>("POST", "/api/cutting-tools", input);
    addToast({ level: "success", title: `Added ${t.name}`, body: `You have ${t.count}.` });
    return t;
  } catch (e) {
    addToast({ level: "error", title: "Tool not added", body: errorMessage(e) });
    return undefined;
  }
}

export async function patchTool(id: string, patch: CuttingToolPatch): Promise<void> {
  try {
    await api<CuttingTool>("PATCH", `/api/cutting-tools/${encodeURIComponent(id)}`, patch);
  } catch (e) {
    addToast({ level: "error", title: "Tool not changed", body: errorMessage(e) });
  }
}

export async function removeTool(id: string): Promise<void> {
  try {
    await api<{ ok: true }>("DELETE", `/api/cutting-tools/${encodeURIComponent(id)}`);
  } catch (e) {
    addToast({ level: "error", title: "Tool not removed", body: errorMessage(e) });
  }
}

/** A file's header tools checked against the inventory; undefined while the list hasn't arrived. */
export function useToolStock(tools: readonly GcodeTool[] | undefined): ToolStock[] | undefined {
  const inv = useCuttingTools((s) => s.tools);
  if (!inv || !tools) return undefined;
  return toolStock(tools, inv);
}
