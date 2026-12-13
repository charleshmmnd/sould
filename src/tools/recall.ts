/**
 * MCP wrapper for the recall tool.
 * Bridges the engine's createRecallToolDef to MCP CallToolResult format.
 */

import type { GlobalPluginState, SessionState } from "../engine/state.js";
import { createRecallToolDef } from "../engine/tools/recall.js";

export async function handleRecall(
  state: GlobalPluginState,
  session: SessionState,
  args: Record<string, unknown>,
): Promise<{ content: Array<{ type: "text"; text: string }>; details?: unknown }> {
  const toolDef = createRecallToolDef(state, session);
  const result = await toolDef.execute("mcp-recall", {
    query: String(args.query ?? ""),
    scope: args.scope as string | undefined,
    limit: args.limit as number | undefined,
  });
  // On an access key the ids handed over go back too, for the access record (the daemon strips them from the answer).
  return session.scope ? { content: result.content, details: result.details } : { content: result.content };
}
