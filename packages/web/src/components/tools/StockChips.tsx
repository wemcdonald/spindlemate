import { gcodeToolLabel, type GcodeTool, type ToolStock } from "@spindlemate/protocol";
import { openAddTool, useToolStock } from "../../cuttingTools.ts";
import "./tools.css";

function title(s: ToolStock): string {
  const from = s.tool.name ? `The file says: ${s.tool.name}. ` : "";
  if (s.have > 0) return `${from}Your tools: ${s.matches.filter((m) => m.count > 0).map((m) => `${m.name} (${m.count})`).join(", ")}`;
  if (s.matches.length > 0) return `${from}You have none left of: ${s.matches.map((m) => m.name).join(", ")}`;
  return `${from}No tool in your list matches${s.tool.makeraId ? " this Makera cutter" : " this size and type"}.`;
}

/**
 * One chip per tool a file's header names: "T1 Ø2 flat · have 3" (green) or "T2 Ø6 ball nose ·
 * none in your tools" (amber). Nothing when the header names no tools. `summary`: one chip for the
 * whole file ("1 tool missing" / "tools in stock"), for lists.
 */
export function StockChips({ tools, summary }: { tools: readonly GcodeTool[] | undefined; summary?: boolean }) {
  const stock = useToolStock(tools);
  if (!stock || stock.length === 0) return null;
  const missing = stock.filter((s) => s.have === 0);
  if (summary) {
    return missing.length ? (
      <span className="chip warn ct-chip" title={missing.map((s) => `${gcodeToolLabel(s.tool)}: ${title(s)}`).join("\n")}>
        {missing.length === 1 ? `${gcodeToolLabel(missing[0]!.tool)} not in your tools` : `${missing.length} tools not in your tools`}
      </span>
    ) : (
      <span className="chip ok ct-chip" title={stock.map((s) => `${gcodeToolLabel(s.tool)}: ${title(s)}`).join("\n")}>
        tools in stock
      </span>
    );
  }
  return (
    <span className="ct-chips">
      {stock.map((s) =>
        s.have > 0 ? (
          <span key={s.tool.number} className="chip ok ct-chip" title={title(s)}>
            {gcodeToolLabel(s.tool)} · have {s.have}
          </span>
        ) : (
          <button key={s.tool.number} className="chip warn ct-chip" title={`${title(s)} Click to add it.`} onClick={() => openAddTool(s.tool.makeraId ? "catalog" : "custom")}>
            {gcodeToolLabel(s.tool)} · none in your tools
          </button>
        ),
      )}
    </span>
  );
}

/** "T2 Ø6 ball nose, T3 Ø2 drill" for the tools a file needs that Will has none of; undefined when none. */
export function useMissingTools(tools: readonly GcodeTool[] | undefined): string | undefined {
  const stock = useToolStock(tools);
  const missing = stock?.filter((s) => s.have === 0) ?? [];
  return missing.length ? missing.map((s) => gcodeToolLabel(s.tool)).join(", ") : undefined;
}

/** A Part's cut step: its file's header tools against the inventory. Nothing for other steps. */
export function OpStockChips({ op, files }: { op: { kind: string; file?: string }; files: readonly { path: string; tools?: GcodeTool[] | undefined }[] | undefined }) {
  const tools = op.kind === "cut" && op.file ? files?.find((f) => f.path === op.file)?.tools : undefined;
  if (!tools || tools.length === 0) return null;
  return <StockChips tools={tools} />;
}
