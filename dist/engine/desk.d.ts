/**
 * The shared desk (Sould 1.0).
 *
 * Two models work on one memory. The desk is where either of them leaves work for the other:
 * a task to pick up, a claim to check independently, a question. It is deliberately small.
 *
 * Rules the desk enforces, because a rule kept only by good intentions is not kept:
 *   - Every item and every reply carries its author (the host the relay serves).
 *   - A review cannot be agreed by the agent that asked for it. Agreement has to come from
 *     the other side, and it has to say what it checked.
 *   - A review that is disputed three times stops and waits for Charles. Two models that
 *     cannot settle something in three rounds will not settle it in thirty.
 *   - An item that waits for Charles is closed only with an approval he granted himself
 *     (src/engine/owner.ts). His words typed in by an agent are a note, not a decision.
 *   - A task has one owner at a time, and says who.
 *   - A memory is shared with the other side only by attaching it to an item addressed to
 *     that side. The sender can attach only what it may read itself, and only what the
 *     recipient's privacy rules allow. Withdrawing the attachment, closing the item, changing
 *     the memory's class or forgetting the memory each end the sharing at once, because the
 *     check is made again on every read.
 *
 * Nothing here sends, publishes, deploys or spends. The desk only records.
 */
export interface DeskStore {
    isAvailable(): boolean;
    queryFirst<T>(sql: string, bindings?: Record<string, unknown>): Promise<T[]>;
    queryExec(sql: string, bindings?: Record<string, unknown>): Promise<void>;
}
export declare const DESK_KINDS: readonly ["task", "review", "question", "note"];
export type DeskKind = (typeof DESK_KINDS)[number];
export declare const DESK_VERDICTS: readonly ["agree", "disagree", "changes", "info"];
export type DeskVerdict = (typeof DESK_VERDICTS)[number];
export type DeskStatus = "open" | "claimed" | "agreed" | "needs_charles" | "closed";
/** Disputed rounds allowed on a review before it stops and waits for Charles. */
export declare const DESK_MAX_ROUNDS = 3;
/** Memories one desk item may carry. */
export declare const ATTACH_MAX = 10;
/** Memories a standing key is handed in one recall. */
export declare const SHARED_MAX = 40;
export interface DeskReply {
    author: string;
    author_model?: string;
    verdict: DeskVerdict;
    body: string;
    evidence?: string;
    at: string;
    /** Set by the daemon only, on a reply written by an unattended session (see gateway/wake.ts). Never taken from a caller's text. */
    unattended?: boolean;
    /** The request number the unattended reply answers: 0 for the item itself, otherwise a reply number. */
    request?: number;
    /** The unattended session said an attended one is needed. The request stays on the waiting list. */
    needs_attended?: boolean;
    /** A random id the daemon gives an unattended reply, so the writer can tell its own reply from another's written in the same instant. */
    reply_id?: string;
}
export interface DeskItem {
    id: string;
    kind: DeskKind;
    title: string;
    body: string;
    author: string;
    author_model?: string;
    to?: string;
    owner?: string;
    status: DeskStatus;
    rounds: number;
    evidence?: string;
    project?: string;
    replies: DeskReply[];
    resolution?: string;
    charles_said?: string;
    /** Memory ids the author shared with the agent this item is addressed to. */
    attached?: string[];
    created_at?: unknown;
    updated_at?: unknown;
}
export interface DeskActor {
    agent: string;
    model?: string;
}
export declare class DeskError extends Error {
}
/** Attach memories to an item, or take them back. Only the item's author can. */
export declare function deskAttach(store: DeskStore, actor: DeskActor, args: Record<string, unknown>, withdraw?: boolean): Promise<DeskItem>;
export interface DeskFeedItem {
    id: string;
    kind: string;
    title: string;
    author: string;
    status: string;
    replies: number;
    lastReplyAuthor: string;
}
/**
 * What the gateway needs to tell an agent that work is waiting: the open items addressed to
 * it, with who wrote them and who replied last. No bodies, no replies' text, no attachments.
 */
export declare function deskFeed(store: DeskStore, agent: string): Promise<DeskFeedItem[]>;
/** One open desk item as the waker sees it: who wrote each reply, and which replies an unattended session wrote. No text. */
export interface LocalFeedItem extends DeskFeedItem {
    to: string;
    replyAuthors: string[];
    unattendedReplies: number[];
    deferred: Array<{
        reply: number;
        request: number;
    }>;
}
/**
 * The desk as the waker needs it for an agent on this computer: every open item the agent
 * wrote or that is addressed to it. Ids, titles and who wrote each reply; no bodies. An
 * access key never gets this (its feed is deskFeed, addressed items only).
 */
export declare function deskFeedLocal(store: DeskStore, agent: string): Promise<LocalFeedItem[]>;
export interface SharedMemory {
    id: string;
    text: string;
    item: string;
}
/**
 * What a standing key may read for its agent right now: memories attached to items addressed
 * to that agent that are not closed. Every condition is checked again on each call, so a
 * withdrawn attachment, a closed item, a forgotten memory or a changed privacy class each
 * stop the sharing with the very next read.
 */
export declare function deskShared(store: DeskStore, agent: string): Promise<SharedMemory[]>;
export declare function deskPost(store: DeskStore, actor: DeskActor, args: Record<string, unknown>): Promise<DeskItem>;
export declare function deskList(store: DeskStore, actor: DeskActor, args: Record<string, unknown>): Promise<DeskItem[]>;
export declare function deskRead(store: DeskStore, args: Record<string, unknown>): Promise<DeskItem>;
export declare function deskClaim(store: DeskStore, actor: DeskActor, args: Record<string, unknown>): Promise<DeskItem>;
export declare function deskReply(store: DeskStore, actor: DeskActor, args: Record<string, unknown>): Promise<DeskItem>;
/**
 * The one write an unattended session can make: a reply to one numbered request, appended
 * only if the thread is exactly as that session read it.
 *
 * The check and the append are one statement. The reply lands only while the item still has
 * `revision` replies, is still open, and holds no unattended reply to the same request. So a
 * session that read the thread before an attended answer, a close, an agreement, a hand to
 * Charles, or another unattended answer loses: nothing of its is written. The same statement
 * reads the stop switch and its generation (wake_state:main), so a session that was running
 * when a stop was committed loses too, also after a resume. The reply judges
 * nothing (verdict info), and the daemon stamps where it came from.
 */
export declare function deskReplyUnattended(store: DeskStore, actor: DeskActor, args: {
    id: unknown;
    body: unknown;
    request: number;
    revision: number;
    generation: number;
    needsAttended?: boolean;
}): Promise<DeskItem>;
/** Does closing this item take Charles's own decision? */
export declare function deskNeedsOwner(item: DeskItem): boolean;
export declare function deskClose(store: DeskStore, actor: DeskActor, args: Record<string, unknown>, opts?: {
    ownerApproved?: boolean;
}): Promise<DeskItem>;
/** One line per item, for a list. */
export declare function deskLine(item: DeskItem): string;
/** The whole item, for reading. */
export declare function deskFull(item: DeskItem): string;
