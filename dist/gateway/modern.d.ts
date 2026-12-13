/**
 * The newer way an app can talk to the gateway (MCP revision 2026-07-28): no opening handshake,
 * every request stands alone, and the app first asks "server/discover" to learn what is offered.
 *
 * ChatGPT asks server/discover on every connection. Until this file the gateway answered
 * "Method not found" and ChatGPT fell back to the older handshake. Answering it commits the app
 * to this revision for the requests that follow, so everything it may then ask is answered here:
 * discover, the tool list, a tool call, and the three events methods.
 *
 * It is off unless the gateway is started with SOULD_GATEWAY_MODERN=1. Off, nothing here runs.
 */
export declare const MODERN_VERSION = "2026-07-28";
export declare const E_METHOD = -32601, E_REQUEST = -32600, E_VERSION = -32022;
/** How long an app may reuse the discover answer and the tool list. Short, so a change or a switch-off is seen soon. */
export declare const MODERN_TTL_MS = 60000;
export interface ModernCtx {
    version: string;
    offersEvents: boolean;
    tools(): Array<Record<string, unknown>>;
    callTool(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>>;
    /** The events methods; each throws an error carrying a numeric code when it refuses. */
    events: Record<"events/list" | "events/subscribe" | "events/unsubscribe", (params: Record<string, unknown>) => Promise<unknown> | unknown>;
}
export interface ModernAnswer {
    status: number;
    body?: unknown;
}
/** True when a request is in the newer revision: it says so in its header or its meta, or it is the discover question itself. */
export declare function isModern(body: unknown, headers: Record<string, string | string[] | undefined>): boolean;
export declare function modernAnswer(body: unknown, ctx: ModernCtx): Promise<ModernAnswer>;
