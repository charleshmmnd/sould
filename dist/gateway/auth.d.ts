/**
 * Sign-in for the Sould gateway (1.0 shared memory).
 *
 * A model outside this machine (ChatGPT is the first) can only reach the memory through the
 * gateway, and only after the owner has approved that one app in his own browser. This file is
 * the approval and the tokens:
 *
 *   - an app registers itself (the standard dynamic registration ChatGPT uses);
 *   - it sends the owner to the approval page, which names the app and asks for the owner's
 *     approval code. The code is made on first start and kept in a file only the owner's
 *     account can read. Nothing is granted without it, and repeated wrong codes lock the page;
 *   - approval gives the app a short-lived access token and a longer refresh token, both tied
 *     to the agent name the owner approved. Only hashes of tokens are written to disk.
 *
 * The agent name is what the rest of Sould uses to decide what this app may read, so it can
 * never be one of the names that mean "runs on the owner's machine".
 */
export declare const ACCESS_TTL_S = 3600;
export declare const REFRESH_TTL_S: number;
export declare const CODE_TTL_MS: number;
export declare const PENDING_TTL_MS: number;
export declare const MAX_CLIENTS = 40;
export declare const MAX_BAD_CODES = 5;
export declare const LOCK_MS: number;
export interface ClientInfo {
    client_id: string;
    redirect_uris: string[];
    client_name?: string;
    [k: string]: unknown;
}
export interface AuthParams {
    state?: string;
    scopes?: string[];
    codeChallenge: string;
    redirectUri: string;
    resource?: URL;
}
interface Pending {
    client: ClientInfo;
    params: AuthParams;
    at: number;
}
/** The agent name an approval may grant: a clean token that is not a local agent's name. */
export declare function remoteAgentName(raw: unknown): string;
export declare function escapeHtml(s: string): string;
export declare class GatewayAuth {
    private readonly dir;
    private readonly now;
    private clients;
    private tokens;
    private pending;
    private codes;
    private badCodes;
    private lockedUntil;
    constructor(dir: string, now?: () => number);
    get ownerCodeFile(): string;
    private readJson;
    private writePrivate;
    private saveTokens;
    readonly clientsStore: {
        getClient: (id: string) => ClientInfo | undefined;
        registerClient: (client: ClientInfo) => ClientInfo;
    };
    /** Step one: remember the request and hand back the id the approval page posts. */
    begin(client: ClientInfo, params: AuthParams): string;
    pendingFor(id: string): Pending | undefined;
    /** Step two: the owner typed the code. Returns where to send the browser, or why not. */
    approve(id: string, typedCode: string, agentRaw: string): {
        redirect: string;
    } | {
        error: string;
    };
    challengeFor(clientId: string, code: string): string;
    private issue;
    /** A code buys tokens once. The redirect address must be the one it was issued for. */
    exchangeCode(clientId: string, code: string, redirectUri?: string): {
        access_token: string;
        token_type: string;
        expires_in: number;
        refresh_token: string;
        scope: string;
    };
    /** A refresh token is used once and replaced. */
    exchangeRefresh(clientId: string, refresh: string): {
        access_token: string;
        token_type: string;
        expires_in: number;
        refresh_token: string;
        scope: string;
    };
    verify(access: string): {
        token: string;
        clientId: string;
        scopes: string[];
        expiresAt: number;
        extra: {
            agent: string;
        };
    };
    revoke(tokenValue: string): void;
    /** The owner's off switch: forget every app and every token. */
    revokeAll(): void;
    approvalPage(id: string, message?: string): string;
}
export {};
