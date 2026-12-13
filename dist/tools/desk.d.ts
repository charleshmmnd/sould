/**
 * desk MCP tool: the shared desk between the models that work on one memory.
 * The rules live in src/engine/desk.ts; this is the tool surface.
 */
import type { GlobalPluginState, SessionState } from "../engine/state.js";
type ToolResult = {
    content: Array<{
        type: "text";
        text: string;
    }>;
    details?: {
        access?: "refused";
        ids?: string[];
    };
};
export declare function handleDesk(state: GlobalPluginState, session: SessionState, args: Record<string, unknown>): Promise<ToolResult>;
export {};
