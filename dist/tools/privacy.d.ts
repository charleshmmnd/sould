/**
 * privacy MCP tool: see and set which privacy class the memories carry.
 *
 *   report   how many memories are in each class, and how many have none
 *   propose  a dry run: read every unclassified memory, suggest a class by word rules
 *            (src/engine/privacy-classify.ts), and show counts and samples. Changes nothing.
 *   apply    write the suggested class onto the memories, for the classes named. Needs an
 *            approval Charles granted for those classes (src/engine/owner.ts): what is shared
 *            is his decision, and this is the step that makes records readable by an agent
 *            outside the machine.
 *   set      put one class on one memory by id (a record can be re-classed here).
 *
 * Local agents only. An agent without full access is never offered this tool.
 */
import type { GlobalPluginState, SessionState } from "../engine/state.js";
type ToolResult = {
    content: Array<{
        type: "text";
        text: string;
    }>;
};
export declare const PRIVACY_PAGE = 1000;
export declare const PRIVACY_MAX_PAGES = 60;
export declare function handlePrivacy(state: GlobalPluginState, session: SessionState, args: Record<string, unknown>): Promise<ToolResult>;
export {};
