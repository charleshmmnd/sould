/**
 * owner_approval MCP tool, and the one check every tool uses before it acts in Charles's name.
 * The rules live in src/engine/owner.ts. An agent can ask, look and list here. It cannot decide:
 * deciding takes the owner's passphrase and happens on the owner page.
 */
import type { GlobalPluginState, SessionState } from "../engine/state.js";
import { OwnerKey, type ApprovalKind } from "../engine/owner.js";
type ToolResult = {
    content: Array<{
        type: "text";
        text: string;
    }>;
};
/** One key object per process, so wrong tries are counted across calls. */
export declare function ownerKey(): OwnerKey;
/** Tests only. */
export declare function setOwnerKeyForTests(k: OwnerKey | null): void;
export declare const OWNER_PAGE_HINT = "Charles answers on the owner page of the Sould gateway (http://127.0.0.1:19780/owner on his computer).";
export interface OwnerCheck {
    confirmed: boolean;
    approvalId?: string;
    note?: string;
}
/**
 * Called by a tool that can act in Charles's name. With an approval id, the approval is checked
 * against exactly what the tool is about to do and spent (an OwnerError stops the tool). Without
 * one, nothing is confirmed, and a bare claim is answered with how to get a real approval.
 */
export declare function ownerCheck(state: GlobalPluginState, session: SessionState, args: Record<string, unknown>, kind: ApprovalKind, content: Record<string, unknown>): Promise<OwnerCheck>;
export declare function handleOwnerApproval(state: GlobalPluginState, session: SessionState, args: Record<string, unknown>): Promise<ToolResult>;
/**
 * The owner page's calls, made by the gateway over the local daemon connection. Every one that
 * reads or changes anything takes the passphrase, and it is checked here.
 */
export declare function handleOwnerPage(state: GlobalPluginState, _session: SessionState, params: Record<string, unknown>): Promise<Record<string, unknown>>;
export {};
