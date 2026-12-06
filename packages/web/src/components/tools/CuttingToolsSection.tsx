import { useCuttingTools } from "../../cuttingTools.ts";
import { ToolList } from "./ToolList.tsx";

/** Settings → Cutting tools: the wide list, and what the copilot does with it. */
export function CuttingToolsSection() {
  const n = useCuttingTools((s) => s.tools?.length ?? 0);
  return (
    <>
      <fieldset className="settings-section ct-section">
        <legend>Your tools</legend>
        <ToolList compact={false} />
      </fieldset>
      <fieldset className="settings-section">
        <legend>What the copilot does with them</legend>
        <p className="dim small">
          When it plans a Part, a toolpath or a cut, it picks from tools you have ({n === 0 ? "none listed yet" : `${n} listed`}) and says which and how many you have. It never plans with a tool you have none of. For Makera cutters it also starts from Makera's speeds, feeds and step-downs for the material. It can add a tool or change a count when you tell it you got or broke one; only you can remove a tool.
        </p>
        <p className="dim small">The Tools tab next to Files shows the same list, for changing counts at the machine.</p>
      </fieldset>
    </>
  );
}
