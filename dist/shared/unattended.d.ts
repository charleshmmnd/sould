/**
 * An unattended session (Sould 1.0): a Claude Code session nobody is watching, started by the
 * gateway's waker because another agent wrote on the desk (see gateway/wake.ts).
 *
 * What it reads on the desk was written outside this session, by another model. So it gets
 * the narrowest thing that still lets it answer: one desk item, to read, and one reply on it.
 * The relay (mcp-client) applies this when it is started with SOULD_UNATTENDED=1 and the item
 * in SOULD_UNATTENDED_ITEM. It is a second wall behind the command-line limits the waker
 * starts Claude Code with. The session has no shell and no file tools, so it cannot change
 * the relay's settings, and nothing it is told can move this wall.
 *
 *   - One tool, the desk. No recall, no saving, no superseding, no approvals.
 *   - Two actions, read and reply, and only on the one item it was started for. No list, no
 *     other thread, no post, close, claim, attach or withdraw.
 *   - One reply, written by the daemon's own unattended path (wake.reply), never by the desk
 *     tool. It is stored as information: it cannot agree to a review, add a disputed round or
 *     send an item to Charles. The daemon stamps it as unattended and marks its first line.
 *   - The reply lands only if the thread is exactly as the session read it. The relay notes
 *     the thread's length before each read and hands it to the daemon with the reply; the
 *     daemon checks and appends in one statement (desk.ts, deskReplyUnattended).
 *   - The stop generation is fixed when the gateway reserves the session, before it is
 *     started, and never refreshed. Every read and the write present that same number, so a
 *     session started before a stop can neither read nor write after it, resumed or not.
 *   - To say "an attended session is needed", the worker replies with any verdict other than
 *     info. That is stored with the reply, and the request stays on the waiting list.
 */
export declare const UNATTENDED_TOOLS: ReadonlySet<string>;
export declare const UNATTENDED_DESK_ACTIONS: ReadonlySet<string>;
export declare const UNATTENDED_MARK = "[unattended session, desk only: no files, commands or memory were used]";
/** Statuses in which nothing is started and no unattended reply is taken. */
export declare const UNATTENDED_CLOSED_STATES: ReadonlySet<string>;
/** What the session is bound to from the moment it is started: its item, its request, and the stop generation then in force. */
export interface UnattendedPin {
    item: string;
    request: number;
    generation: number;
}
export declare function isUnattended(env?: NodeJS.ProcessEnv): boolean;
/** The one item and request this session was started for. A missing or damaged pin allows nothing. */
export declare function unattendedPin(env?: NodeJS.ProcessEnv): UnattendedPin | null;
/** Why this call is refused in an unattended session, or null when it may go on. */
export declare function unattendedRefusal(tool: string, args: Record<string, unknown>, pin: UnattendedPin | null, repliesSoFar: number): string | null;
/** What an unattended reply is reduced to before it goes to the daemon: its words, and whether it defers to an attended session. */
export interface UnattendedReply {
    body: string;
    needsAttended: boolean;
}
/**
 * The worker has the ordinary desk tool, so it says "an attended session is needed" with the
 * one field it has for a judgement: any verdict other than info. Nothing else it sends is kept.
 */
export declare function unattendedReply(args: Record<string, unknown>): UnattendedReply;
