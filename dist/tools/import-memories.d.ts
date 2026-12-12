/**
 * import_memories MCP tool: a controlled way for an agent to contribute what it already knows.
 *
 * Built for the 1.0 consolidation: one model has years of history in this graph, another holds
 * its own accumulated knowledge of the same person somewhere this graph cannot read. The
 * second one writes that knowledge in here, item by item, each with where it came from.
 *
 * What an import may and may not do:
 *   - every item is stored under the importing agent's name, marked as imported, with its
 *     source, its original date when known, the contributor's confidence, and whether Charles
 *     confirmed it;
 *   - an item is never stored as verified: the importer is reporting what it remembers, and
 *     memory is not a check;
 *   - an import never replaces, retires or outranks an existing record. Text that is already
 *     here keeps its first author and is reported as already known. A disagreement with an
 *     existing record is raised with supersede, which keeps both as a dispute;
 *   - an item needs a privacy class, so nothing arrives unclassified.
 */
import type { GlobalPluginState, SessionState } from "../engine/state.js";
export declare const IMPORT_MAX_ITEMS = 40;
type ToolResult = {
    content: Array<{
        type: "text";
        text: string;
    }>;
};
export declare function handleImportMemories(state: GlobalPluginState, session: SessionState, args: Record<string, unknown>): Promise<ToolResult>;
export {};
