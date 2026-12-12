/**
 * resources MCP tool: what this machine can take, and whether a job fits.
 * The measuring lives in src/engine/resources.ts.
 */

import type { GlobalPluginState, SessionState } from "../engine/state.js";
import { checkFits, formatReading, readMachine } from "../engine/resources.js";
import { homedir } from "node:os";

type ToolResult = { content: Array<{ type: "text"; text: string }> };
const say = (text: string): ToolResult => ({ content: [{ type: "text", text }] });

export async function handleResources(
  _state: GlobalPluginState,
  _session: SessionState,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  const action = String(args.action ?? "report");
  if (action === "report") {
    const extra = typeof args.path === "string" && args.path.trim() ? [args.path.trim()] : [];
    return say(formatReading(readMachine({ extraPaths: extra })));
  }
  if (action === "check") {
    const need = Number(args.need_mb);
    if (!Number.isFinite(need) || need <= 0) return say(`resources: "need_mb" is required for check: how many megabytes the job will write.`);
    const path = typeof args.path === "string" && args.path.trim() ? args.path.trim() : homedir();
    const fit = checkFits(path, Math.round(need));
    return say(`${fit.ok ? "OK" : "NO"}: a job writing ${fit.needMb} MB at ${fit.path} ${fit.reason}.`);
  }
  return say(`Unknown resources action "${action}". Use report or check.`);
}
