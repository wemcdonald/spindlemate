import type { CopilotDisplayMessage } from "@spindlemate/protocol";

/** The chat as it's drawn: single messages, and runs of tool calls with nothing in between. */
export type ChatBlock =
  | { kind: "message"; key: string; message: CopilotDisplayMessage }
  | { kind: "tools"; key: string; calls: CopilotDisplayMessage[] };

/**
 * Fold consecutive tool messages into one block. `live`: the turn is still working, so the chat ends
 * in a tools block even before the first call has a result. A tools block is keyed by what it follows
 * (`start` for the first), so it stays the same row, open or closed, from its first call to its last.
 */
export function chatBlocks(messages: readonly CopilotDisplayMessage[], live: boolean, start = "start"): ChatBlock[] {
  const out: ChatBlock[] = [];
  let prev = start;
  for (const m of messages) {
    const last = out.at(-1);
    if (m.role !== "tool") out.push({ kind: "message", key: m.id, message: m });
    else if (last?.kind === "tools") last.calls.push(m);
    else out.push({ kind: "tools", key: `tools-${prev}`, calls: [m] });
    prev = m.id;
  }
  if (live && out.at(-1)?.kind !== "tools") out.push({ kind: "tools", key: `tools-${prev}`, calls: [] });
  return out;
}

/** The server writes a failed call as "name failed: …", and a plan the safety check refused as "Plan rejected …". */
export const toolFailed = (m: CopilotDisplayMessage): boolean => m.text.startsWith(`${m.toolName ?? "tool"} failed:`) || m.text.startsWith("Plan rejected");

/** "part_read ×3, part_run": the tools a block used, in the order they first ran. */
export function toolNames(calls: readonly CopilotDisplayMessage[]): string {
  const n = new Map<string, number>();
  for (const c of calls) n.set(c.toolName ?? "tool", (n.get(c.toolName ?? "tool") ?? 0) + 1);
  return [...n].map(([name, count]) => (count > 1 ? `${name} ×${count}` : name)).join(", ");
}
