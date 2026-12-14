#!/usr/bin/env node
/**
 * Sould gateway (1.0 shared memory): the door a model outside this machine comes through.
 *
 * ChatGPT can only add a tool server it reaches over HTTPS with an OAuth sign-in. This process
 * is that server. It holds no memory itself: every tool call is passed to the running Sould
 * daemon with the agent name the owner approved, and the daemon decides what that name may
 * read. Design rules:
 *
 *   - it listens on this machine only (127.0.0.1). Making it reachable from outside is a
 *     separate, deliberate step the owner takes (a tunnel or a proxy with a certificate), and
 *     then SOULD_GATEWAY_PUBLIC_URL must name the public address;
 *   - no tool is served without a token, and no token exists without the owner's approval,
 *     given with a passphrase only he knows (the owner page, /owner, is served here too);
 *   - it serves five tools and refuses the rest before the daemon is asked;
 *   - it refuses to start against a daemon too old to apply the access rules, because an old
 *     daemon would ignore the agent name and answer as if the owner were asking.
 *
 * Environment: SOULD_GATEWAY_PORT (default 19780), SOULD_GATEWAY_PUBLIC_URL (https address the
 * outside world uses, when exposed), SOULD_GATEWAY_DIR (default ~/.sould/gateway).
 */
import { type KeyScope } from "../engine/access.js";
import { GatewayAuth } from "./auth.js";
import { EventHub, type WebhookPost } from "./events.js";
import { type FileDeps } from "./files.js";
/** The first daemon version that applies per-agent access rules. */
export declare const MIN_DAEMON_VERSION: string;
/** The installed package version, read from package.json so it never goes stale. */
export declare const GATEWAY_VERSION: string;
export declare function versionAtLeast(have: string, need: string): boolean;
/** The tools a signed-in remote agent is offered, with the hints ChatGPT reads. */
export declare function gatewayTools(scoped?: boolean | KeyScope): Array<Record<string, unknown>>;
/** True only for a request made straight from this computer to its loopback address. */
export declare function isLocalOnly(remote: string | undefined, headers: Record<string, string | string[] | undefined>): boolean;
export type DaemonCall = (method: string, params: Record<string, unknown>) => Promise<{
    content: Array<{
        type: "text";
        text: string;
    }>;
}>;
/** One tool call from a remote agent: checked here, then passed to the daemon under its name. */
export declare function forwardToolCall(call: DaemonCall, agentRaw: unknown, sessionId: string, name: string, args: Record<string, unknown>, scope?: KeyScope): Promise<{
    content: Array<{
        type: "text";
        text: string;
    }>;
} | {
    isError: boolean;
    content: {
        type: "text";
        text: string;
    }[];
}>;
export interface GatewayOpts {
    auth: GatewayAuth;
    call: DaemonCall;
    issuer: URL;
    port: number;
    allowedHosts?: string[];
    events?: EventHub;
    modern?: boolean;
    files?: FileDeps;
    dir?: string;
}
/** What the file hand-over needs from the running gateway: its grants, the real download, and the daemon for the item check and the record. */
export declare function makeFileDeps(dir: string, call: DaemonCall, get?: import("./files.js").FileGet): FileDeps;
/** The hub the running gateway uses: its subscriptions live beside the keys, its feed and record come from the daemon. */
export declare function makeEventHub(dir: string, auth: GatewayAuth, call: DaemonCall, post?: WebhookPost): EventHub;
/** The method names in a request body, for the log. Anything that is not a plain method name is shown as "?". */
export declare function requestMethods(body: unknown): string;
/**
 * What the gateway itself knows for the Command Center: its own version, whether the waker is
 * switched on and holding, and (with the owner's session) the waker's record and the list of
 * work committed but not live. Read from files on this computer at the moment of asking.
 */
export declare function centerLocal(dir: string | undefined, detail: boolean, daemonVersion: string, env?: NodeJS.ProcessEnv, now?: number): Record<string, unknown>;
export declare function buildApp(opts: GatewayOpts): Express;
