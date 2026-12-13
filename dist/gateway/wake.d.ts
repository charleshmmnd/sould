/**
 * The waker (Sould 1.0): Claude Code answers the desk when no session is open.
 *
 * Until now another agent's desk reply reached Claude Code only while a session was open and
 * watching. With the waker switched on (SOULD_WAKE=1 on the gateway), the gateway looks at the
 * desk every 15 seconds for the agent on this computer. When somebody else wrote something it
 * has not answered, the gateway starts one short Claude Code session that nobody is watching.
 * That session can read that one item and reply on it once, and nothing else
 * (shared/unattended.ts). The rules about what counts as a request are in engine/wake-check.ts.
 *
 * What this file guarantees:
 *   - Off unless switched on. Switched on, the first pass takes what is already on the desk
 *     as seen, so old threads do not start sessions. A stop file (wake-stop beside the keys)
 *     halts it at once without a restart.
 *   - One session at a time, one item per session, at most MAX_WAKES_PER_HOUR an hour.
 *   - No loop: once an unattended answer stands on an item, nothing more is started for that
 *     item until an attended session has written on it. What arrives meanwhile goes on the
 *     waiting list for an attended session, and is said so on the record.
 *   - One request starts at most one session, across restarts. The only second try is for a
 *     session that failed to run (non-zero exit) and left no answer, once.
 *   - A request is tracked by its reply number. One that arrives while an answer to an
 *     earlier one is being written goes on the waiting list; it is not hidden by that answer.
 *     Only a reply written after the request counts as its answer.
 *   - While an attended session says it is present, nothing is started. That is a hint, not
 *     a lock: the unattended reply is checked again by the daemon at the moment it is sent.
 *     Work held longer than OVERDUE_MS is said so on the record.
 *   - Agreed, closed and owner-wait items start nothing.
 *   - A deferral is an answer that leaves the request open. When the session replies that an
 *     attended one is needed, the daemon stores that with the reply and the request stays on
 *     the waiting list, even across a crash or restart.
 *   - Two gateway processes cannot both start a session, for one request or for two: the
 *     running place, the hour's count and the request are reserved together under one lock,
 *     and each is checked again inside it.
 *   - A gateway that dies during a session leaves no gap: the next pass reads the desk, writes
 *     the missing end line, and starts nothing again for a request that was answered.
 *   - The record comes first: a line before a session starts, a line when it ends saying
 *     whether an answer now stands, and a line for everything left for an attended session.
 *   - The prompt is fixed text and one item id. Nothing another agent wrote is ever put in it.
 */
import type { LocalFeedItem } from "../engine/desk.js";
export declare const MAX_WAKES_PER_HOUR = 4;
export declare const MAX_WAKES_PER_ITEM = 8;
export declare const SESSION_LIMIT_MS: number;
export declare const PRESENCE_FRESH_MS = 120000;
export declare const OVERDUE_MS: number;
export declare const MAX_TRIES = 2;
export interface SessionResult {
    code: number | null;
    seconds: number;
    timedOut: boolean;
    output: string;
}
export interface WakeDeps {
    /** Open desk items the agent wrote or was sent, from the daemon. Ids and who wrote each reply. */
    feed(agent: string): Promise<LocalFeedItem[]>;
    /** Start one unattended session for one request and wait for it to end. */
    run(prompt: string, limitMs: number, pin: {
        item: string;
        request: number;
        generation: number;
    }): Promise<SessionResult>;
    now?: () => number;
    log?: (msg: string) => void;
    /** Have unattended sessions been stopped? The gateway asks the daemon, which holds the switch and takes the stop file in. */
    stopped?: () => boolean | WakeSwitch | Promise<boolean | WakeSwitch>;
}
/** The stop switch as the daemon holds it. The generation rises on every stop and every resume. */
export interface WakeSwitch {
    stopped: boolean;
    generation: number;
}
export interface Waiting {
    eventId: string;
    item: string;
    request: number;
    why: string;
    at: number;
}
export type TickOutcome = "stopped" | "off-baseline" | "nothing" | "busy" | "held" | "left" | "ceiling" | "ran" | "feed-failed";
/** The whole prompt of an unattended session. Fixed words and one desk item id. */
export declare function wakePrompt(item: string): string;
export declare class Waker {
    private dir;
    private agent;
    private deps;
    private file;
    private logFile;
    private presenceFile;
    private running;
    private lastNote;
    private heldSince;
    private overdueSaid;
    private now;
    private say;
    constructor(dir: string, agent: string, deps: WakeDeps);
    private read;
    private write;
    /** One line on the wake record. Throws if it cannot be written: no record, no session. */
    private record;
    /** Say something once, not on every 15 second pass. */
    private note;
    /** Put a request on the waiting list for an attended session, and say so on the record. */
    private leave;
    /**
     * Bring the waiting list in line with the desk. It grows by every request an unattended
     * reply deferred (read from what the daemon stored with that reply, so it survives a crash
     * between the reply and this file), and shrinks only when an attended session has written
     * after the request or the item is done. True when the list changed.
     */
    private reconcile;
    /**
     * Reserve one try of one request for this process. The file is created exclusively, so of
     * two gateways that see the same request in the same second, one starts a session and the
     * other does not. False when somebody else holds it.
     */
    private claim;
    /** Is an attended session saying it is here? It touches the presence file while it watches. */
    attended(): boolean;
    /** What is left for an attended session, oldest first. */
    waiting(): Waiting[];
    tick(): Promise<TickOutcome>;
    /**
     * Reserve the one running place, a place in this hour's count, and this try of this request,
     * all under one lock and all checked again inside it. Two gateway processes that each saw
     * room a moment ago cannot both go on: the second finds the place taken, the hour full, or
     * the request gone. The start line is written here, before anything is reserved.
     */
    private reserve;
    private owner;
    /** Is the session this entry names still running? A dead process, a dead owner in this process, or one far past the time limit is not. */
    private alive;
    /**
     * A session a gateway process started and did not live to finish: its end line was never
     * written. The desk says how it ended. One reply after the request means it answered, and
     * nothing is started again for it; none means the request goes to an attended session.
     */
    private recover;
    private session;
}
/** Where the claude command is. A service's PATH is short, so the usual install place is tried too. */
export declare function claudeCommand(env?: NodeJS.ProcessEnv): string;
/** The command line of an unattended session. Every limit here is enforced by Claude Code, not by the prompt. */
export declare function sessionArgs(prompt: string, mcpConfigFile: string): string[];
/** The real runner: one claude process in an empty folder, stopped at the time limit. */
export declare function makeRunner(dir: string, agent: string, log?: (m: string) => void): WakeDeps["run"];
/** What is left for an attended session, read straight from the file (for --wake-log). */
export declare function wakeWaiting(dir: string): Waiting[];
/** The wake record, newest last, for --wake-log. */
export declare function wakeLog(dir: string, lines?: number): string[];
