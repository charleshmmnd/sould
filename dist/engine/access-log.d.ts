/**
 * The access record for scoped keys (Sould 1.0).
 *
 * Every call made on an access key is written here before its answer goes out: which key,
 * which agent, which tool and action, what it was aimed at, what it was handed, and whether
 * it was allowed. If the record cannot be written, the answer is withheld. A read nobody can
 * account for later is a read that should not have happened.
 */
import { type KeyScope } from "./access.js";
export interface AccessLogStore {
    isAvailable(): boolean;
    queryFirst<T>(sql: string, bindings?: Record<string, unknown>): Promise<T[]>;
}
export interface KeyAccess {
    key: string;
    agent: string;
    tool: string;
    action: string;
    target: string;
    outcome: "allowed" | "refused";
    returned: string[];
    at?: unknown;
}
/** Build the record for one call from what was asked and what came back. */
export declare function keyAccessEntry(scope: KeyScope, agent: string, tool: string, args: Record<string, unknown>, result: unknown, refusedOutright?: boolean): KeyAccess;
export declare function writeKeyAccess(store: AccessLogStore, entry: KeyAccess): Promise<void>;
export declare function readKeyAccess(store: AccessLogStore, key: string, limit?: number): Promise<KeyAccess[]>;
export declare function keyAccessLine(e: KeyAccess): string;
/**
 * A call the gateway turned away before any tool ran (a tool the key does not have). It is
 * written to the record all the same: what a key tried is part of what it did.
 */
export declare function recordRefused(store: AccessLogStore, scope: KeyScope, agent: string, tool: string, args: Record<string, unknown>): Promise<void>;
/** An event sent to a key's subscriber: it hands over an item's id and title, so it is on the record like any read. */
export declare function recordDelivery(store: AccessLogStore, scope: KeyScope, agent: string, item: string): Promise<void>;
/** A file handed over on a key (or a refused attempt): on the record like any other call. No address, no bytes. */
export declare function recordFile(store: AccessLogStore, scope: KeyScope, agent: string, item: string, slot: string, refused: boolean): Promise<void>;
/** What goes back in place of an answer whose record could not be written. */
export declare const UNRECORDED = "This access key's call could not be recorded, so nothing was returned. Try again shortly.";
/**
 * One call on an access key, start to finish: a tool outside the key's two is refused without
 * running, the call is written to the access record, and only then does the answer go out.
 * If the record cannot be written, the answer is withheld.
 */
export declare function scopedCall(store: AccessLogStore, scope: KeyScope, agent: string, tool: string, args: Record<string, unknown>, run: () => Promise<unknown>, onError?: (msg: string, err: unknown) => void): Promise<unknown>;
