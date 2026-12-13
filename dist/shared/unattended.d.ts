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
 *   - One reply. Its verdict is always "info": it judges nothing, so it cannot agree to a
 *     review, add a disputed round or send an item to Charles.
 *   - Every reply is marked, so the reader knows no person and no tool stood behind it.
 *   - Before the reply goes out the relay asks the daemon whether it is still wanted
 *     (wake.check): not if an attended session answered meanwhile, the item closed or went to
 *     Charles, or the stop file exists.
 */
export declare const UNATTENDED_TOOLS: ReadonlySet<string>;
export declare const UNATTENDED_DESK_ACTIONS: ReadonlySet<string>;
export declare const UNATTENDED_MARK = "[unattended session, desk only: no files, commands or memory were used]";
/** Statuses in which nothing is started and no unattended reply is taken. */
export declare const UNATTENDED_CLOSED_STATES: ReadonlySet<string>;
export interface UnattendedPin {
    item: string;
    request: number;
}
export declare function isUnattended(env?: NodeJS.ProcessEnv): boolean;
/** The one item and request this session was started for. A missing or damaged pin allows nothing. */
export declare function unattendedPin(env?: NodeJS.ProcessEnv): UnattendedPin | null;
/** Why this call is refused in an unattended session, or null when it may go on. */
export declare function unattendedRefusal(tool: string, args: Record<string, unknown>, pin: UnattendedPin | null, repliesSoFar: number): string | null;
/** The arguments as they are sent on: a reply is marked as unattended, once, and judges nothing. */
export declare function unattendedArgs(args: Record<string, unknown>): Record<string, unknown>;
