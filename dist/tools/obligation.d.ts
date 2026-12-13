/**
 * obligation MCP tool: work that stays owed until a different agent has verified it.
 * The rules live in src/engine/obligations.ts; this is the tool surface.
 */
import type { GlobalPluginState, SessionState } from "../engine/state.js";
type ToolResult = {
    content: Array<{
        type: "text";
        text: string;
    }>;
};
export declare function handleObligation(state: GlobalPluginState, session: SessionState, args: Record<string, unknown>): Promise<ToolResult>;
export {};
