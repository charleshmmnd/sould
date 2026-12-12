/**
 * resources MCP tool: what this machine can take, and whether a job fits.
 * The measuring lives in src/engine/resources.ts.
 */
import type { GlobalPluginState, SessionState } from "../engine/state.js";
type ToolResult = {
    content: Array<{
        type: "text";
        text: string;
    }>;
};
export declare function handleResources(_state: GlobalPluginState, _session: SessionState, args: Record<string, unknown>): Promise<ToolResult>;
export {};
