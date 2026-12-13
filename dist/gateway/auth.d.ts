/**
 * Sign-in for the Sould gateway (1.0 shared memory).
 *
 * A model outside this machine (ChatGPT is the first) can only reach the memory through the
 * gateway, and only after the owner has approved that one app in his own browser. This file is
 * the approval and the tokens:
 *
 *   - an app registers itself (the standard dynamic registration ChatGPT uses);
 *   - it sends the owner to the approval page, which names the app and asks for the owner's
 *     passphrase (src/engine/owner.ts). Nothing is granted without it. The code file made on
 *     first start now only proves someone is at the owner's computer when the passphrase is
 *     first set: every local agent can read that file, so it approves nothing;
 *   - approval gives the app a short-lived access token and a longer refresh token, both tied
 *     to the agent name the owner approved. Only hashes of tokens are written to disk.
 *
 * The agent name is what the rest of Sould uses to decide what this app may read, so it can
 * never be one of the names that mean "runs on the owner's machine".
 */
import { type KeyScope } from "../engine/access.js";
export interface KeyRow {
    name: string;
    agent: string;
    scope: KeyScope;
    createdAt: number;
    approval: string;
}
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
    /**
     * The set-up code from the file on the owner's own computer. Since 1.0 it proves only that
     * someone is at that computer, which is what setting the passphrase for the first time needs.
     * It no longer approves anything: every local agent can read that file.
     */
    checkOwnerCode(typedCode: string): "ok" | "locked" | "wrong";
    /** What the app-approval form is about to grant, for the daemon to approve under the passphrase. */
    describePending(id: string, agentRaw: string): {
        app: string;
        agent: string;
    } | {
        error: string;
    };
    /**
     * Step two: the owner approved. The caller has already had the daemon check his passphrase
     * for this app and this agent name. Returns where to send the browser, or why not.
     */
    grant(id: string, agentRaw: string): {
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
    private readKeys;
    keyFile(name: string): string;
    /** The same value as a ready "Authorization" header, for a relay that reads a header from a file. */
    bearerFile(name: string): string;
    /** Make a key. The value goes only into a file the owner's account can read; its hash is kept. */
    issueKey(name: string, agentRaw: string, scopeRaw: unknown, approval: string): string;
    /** The off switch for one key. True if there was one. */
    revokeKey(name: string): boolean;
    listKeys(): KeyRow[];
    private keyFor;
    verify(access: string): {
        token: string;
        clientId: string;
        scopes: string[];
        expiresAt: number;
        extra: {
            agent: string;
            scope?: KeyScope;
            key?: string;
        };
    };
    revoke(tokenValue: string): void;
    /** The owner's off switch: forget every app and every token. */
    revokeAll(): void;
    approvalPage(id: string, message?: string): string;
}
export {};
