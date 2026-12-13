/**
 * The waker's rules about the desk (Sould 1.0), kept apart from the code that starts sessions
 * so the daemon and the gateway judge by the same words.
 *
 * A request is one thing another agent wrote that the local agent has not answered: a new
 * item sent to it (request 0), or a reply numbered n. It is tracked by that number, never by
 * "who wrote last", so a request that arrives while an answer to an earlier one is being
 * written is not lost behind that answer.
 */
import { type DeskStore, type LocalFeedItem } from "./desk.js";
export interface PendingRequest {
    eventId: string;
    item: string;
    request: number;
    from: string;
    kind: string;
    title: string;
    /** True when the local agent's newest reply on the item was written by an unattended session. */
    afterUnattended: boolean;
}
/** The number of the local agent's newest reply on the item, 0 if it has not replied. */
export declare function lastOwnReply(agent: string, i: LocalFeedItem): number;
/**
 * What is waiting on the local agent: per open item, the newest writing by somebody else that
 * comes after the agent's own newest reply. Agreed, closed and owner-wait items give nothing.
 */
export declare function pendingRequests(agent: string, items: LocalFeedItem[]): PendingRequest[];
/** Was the request answered by the local agent after it was made? Only a later reply counts, never an old one. */
export declare function answeredAfter(agent: string, i: LocalFeedItem | undefined, request: number): boolean;
/** Replies by others numbered above the request and below the local agent's answer: they came in while it was being written. */
export declare function arrivedDuring(agent: string, i: LocalFeedItem | undefined, request: number): number[];
export declare function stopFile(env?: NodeJS.ProcessEnv): string;
/** Why an unattended reply to this request must not be sent now, or null when it may. Asked at the moment of replying. */
export declare function replyNotWanted(agent: string, i: LocalFeedItem | undefined, request: number, stopped?: boolean): string | null;
/**
 * The stop switch, kept where the reply statement can read it. One row, wake_state:main.
 * `generation` goes up on every stop and every resume. An unattended session is told the
 * generation when it reads its item and must present the same one to write, so a session
 * that was running when a stop was committed can never write, even after a resume.
 */
export interface WakeState {
    stopped: boolean;
    generation: number;
}
export declare function wakeState(store: DeskStore): Promise<WakeState>;
export declare function wakeSetStopped(store: DeskStore, stopped: boolean): Promise<WakeState>;
/** The state after taking the stop file into account: a stop file that the row does not know yet is committed to the row now. */
export declare function wakeStateSynced(store: DeskStore, fileExists?: boolean): Promise<WakeState>;
/**
 * What the daemon answers an unattended session before each read: may it go on, and how long
 * is the thread now. The generation is the one the session was started with, never a fresh
 * one: after a stop or a resume the old session is told no, and it is given no new number.
 */
export declare function wakeCheck(store: DeskStore, agent: string, item: string, request: number, generation: number, fileExists?: boolean): Promise<{
    ok: true;
    revision: number;
} | {
    ok: false;
    error: string;
}>;
