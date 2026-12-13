/**
 * MCP Events for the gateway (Sould 1.0): how the other model is told that work is waiting.
 *
 * ChatGPT subscribes (events/subscribe) with a webhook address and a signing secret. When a
 * desk item addressed to the subscribed key's agent is waiting on that agent, the gateway
 * posts one small signed event to the webhook. The event carries the item's id, kind, title
 * and who it is from. It never carries the body or an attached memory: the model reads those
 * through the desk and recall tools, where every read is checked and recorded.
 *
 * What this file guarantees:
 *   - Only a standing access key can subscribe, and only for its own agent.
 *   - One event per thing that happened, ever: an item being assigned, or one reply from
 *     someone else. The set of events already sent is kept per key on disk, so a retry, a
 *     restart, a refresh or a second subscription cannot send it again.
 *   - Nothing the agent wrote itself causes an event for that agent, an item that waits for
 *     Charles causes none, and both an item and a key have a ceiling. A reply loop between
 *     two models runs into those and stops.
 *   - A revoked key's subscriptions are dropped before anything else is sent.
 *   - Each delivery is written to the access record first. No record, no delivery.
 *   - The webhook must be public HTTPS. Private, local and redirected addresses are refused.
 */
import type { KeyScope } from "../engine/access.js";
export declare const EVENT_NAME = "desk.waiting";
export declare const MAX_EVENTS_PER_ITEM = 8;
export declare const MAX_EVENTS_PER_HOUR = 20;
export declare const MAX_ATTEMPTS = 5;
/** An event the agent has not answered is sent again after this long, this many times at most. */
export declare const REMIND_AFTER_MS: number;
export declare const MAX_REMINDERS = 2;
export declare const MAX_SUBSCRIPTIONS_PER_KEY = 4;
export declare const DEFAULT_TTL_MS: number;
export declare const MAX_TTL_MS: number;
/** JSON-RPC error codes: OpenAI's page gives -32015 for a callback that fails its check. */
export declare const E_INVALID = -32602, E_FORBIDDEN = -32024, E_CALLBACK = -32015;
export declare class EventError extends Error {
    readonly code: number;
    readonly data?: Record<string, unknown> | undefined;
    constructor(code: number, message: string, data?: Record<string, unknown> | undefined);
}
export declare function eventCatalog(): Array<Record<string, unknown>>;
/** One desk item addressed to an agent, as the daemon reports it for events. */
export interface FeedItem {
    id: string;
    kind: string;
    title: string;
    author: string;
    status: string;
    replies: number;
    lastReplyAuthor: string;
}
export interface WaitingEvent {
    eventId: string;
    item: string;
    reason: "assigned" | "reply" | "reminder";
    replyNumber: number;
    from: string;
    kind: string;
    title: string;
}
/**
 * The events an agent is owed for the desk as it stands. An event is owed only for something
 * another agent wrote: the item itself, or the latest reply. Never for the agent's own writing.
 */
export declare function eventsOwed(agent: string, items: FeedItem[]): WaitingEvent[];
/**
 * The reminder owed for an event that was accepted and never answered, or null.
 *
 * 2026-12-13: the receiver accepted wake-ups and its runs then failed or never began, so one
 * delivery was not enough. An event is still in `owed` only while the item waits on the agent,
 * so an answer ends the reminders by itself. A note asks for no answer and an agreed item is
 * settled: neither is reminded. Bounded: MAX_REMINDERS per event, each REMIND_AFTER_MS apart.
 */
export declare function reminderOwed(ev: WaitingEvent, status: string, sent: Set<string>, sentAt: Record<string, number>, now: number): WaitingEvent | null;
export interface Subscription {
    id: string;
    key: string;
    agent: string;
    url: string;
    secret: string;
    oldSecret?: string;
    args: string;
    expiresAt: number;
    createdAt: number;
}
export interface WebhookResult {
    status: number;
    body: string;
}
export type WebhookPost = (url: string, headers: Record<string, string>, body: string) => Promise<WebhookResult>;
export interface HubDeps {
    post: WebhookPost;
    /** The agent's desk items, from the daemon, asked for under the subscribed key's own scope. */
    feed(agent: string, scope: KeyScope): Promise<FeedItem[]>;
    /** Write one delivery to the access record. Must throw if it was not written. */
    record(scope: KeyScope, agent: string, item: string): Promise<void>;
    /** The key's current scope, or undefined once it is revoked. Read fresh every time. */
    keyScope(name: string): {
        agent: string;
        scope: KeyScope;
    } | undefined;
    now?: () => number;
    log?: (msg: string) => void;
    wait?: (ms: number) => Promise<void>;
    /** Largest event body sent, in bytes. Only tests set it. */
    bodyLimit?: number;
}
/** Canonical JSON: the same arguments in any key order give the same text. */
export declare function canonical(v: unknown): string;
/** Standard Webhooks: HMAC-SHA256 over "id.timestamp.body" with the decoded secret. */
export declare function sign(secret: string, id: string, timestamp: number, body: string): string;
export declare class EventHub {
    private dir;
    private deps;
    private file;
    private ticking;
    private now;
    private say;
    private wait;
    constructor(dir: string, deps: HubDeps);
    private read;
    private write;
    list(): Array<Omit<Subscription, "secret" | "oldSecret">>;
    private principal;
    private static subId;
    private checkRequest;
    /** events/subscribe: create or refresh. A new address is proved with a signed challenge first. */
    subscribe(keyName: string | undefined, params: Record<string, unknown>): Promise<{
        id: string;
        refreshBefore: string;
        cursor: null;
        truncated: false;
    }>;
    /** events/unsubscribe: idempotent, and only ever touches the caller's own subscription. */
    unsubscribe(keyName: string | undefined, params: Record<string, unknown>): Record<string, never>;
    private verifyCallback;
    /** One pass: drop what must be dropped, then send what is owed. Never runs twice at once. */
    tick(): Promise<{
        sent: number;
        failed: number;
        dropped: number;
        refused: number;
    }>;
    private mark;
    /** One event to one subscription: the same id and body on every attempt, a fresh timestamp and signature. */
    private deliver;
}
/** Is this address one the gateway must never post to? Loopback, private, link-local, and the like. */
export declare function isPrivateAddress(ip: string): boolean;
/**
 * The real webhook post: public HTTPS only. The name is resolved here, every address it
 * resolves to must be public, and the connection is made to the checked address while the
 * certificate is still verified against the name. A redirect is an error, not followed.
 */
export declare const safePost: WebhookPost;
