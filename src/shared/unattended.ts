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

export const UNATTENDED_TOOLS: ReadonlySet<string> = new Set(["desk"]);
export const UNATTENDED_DESK_ACTIONS: ReadonlySet<string> = new Set(["read", "reply"]);
export const UNATTENDED_MARK = "[unattended session, desk only: no files, commands or memory were used]";
/** Statuses in which nothing is started and no unattended reply is taken. */
export const UNATTENDED_CLOSED_STATES: ReadonlySet<string> = new Set(["closed", "needs_charles", "agreed"]);

/** What the session is bound to from the moment it is started: its item, its request, and the stop generation then in force. */
export interface UnattendedPin { item: string; request: number; generation: number }

export function isUnattended(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.SOULD_UNATTENDED === "1";
}

/** The one item and request this session was started for. A missing or damaged pin allows nothing. */
export function unattendedPin(env: NodeJS.ProcessEnv = process.env): UnattendedPin | null {
  const item = String(env.SOULD_UNATTENDED_ITEM ?? "");
  const request = Number(env.SOULD_UNATTENDED_REQUEST ?? "");
  const generation = Number(env.SOULD_UNATTENDED_GENERATION ?? "");
  if (!/^desk_item:[A-Za-z0-9_]+$/.test(item) || !Number.isInteger(request) || request < 0) return null;
  if (env.SOULD_UNATTENDED_GENERATION === undefined || env.SOULD_UNATTENDED_GENERATION === "" || !Number.isInteger(generation) || generation < 0) return null;
  return { item, request, generation };
}

/** Why this call is refused in an unattended session, or null when it may go on. */
export function unattendedRefusal(tool: string, args: Record<string, unknown>, pin: UnattendedPin | null, repliesSoFar: number): string | null {
  if (!pin) return "This unattended session was started without a desk item. It can do nothing.";
  if (!UNATTENDED_TOOLS.has(tool)) return `This is an unattended session. It has the desk tool only; "${tool}" is not available.`;
  const action = String(args.action ?? "");
  if (!UNATTENDED_DESK_ACTIONS.has(action)) return `This is an unattended session. On the desk it can only read ${pin.item} and reply on it once; "${action || "(no action)"}" waits for an attended session.`;
  if (String(args.id ?? "") !== pin.item) return `This is an unattended session for ${pin.item} only. It cannot read or write any other item.`;
  if (args.attach !== undefined) return "This is an unattended session. It cannot attach memories.";
  if (action === "reply" && repliesSoFar >= 1) return "This unattended session has already replied once. It cannot reply again.";
  return null;
}

/** What an unattended reply is reduced to before it goes to the daemon: its words, and whether it defers to an attended session. */
export interface UnattendedReply { body: string; needsAttended: boolean }

/**
 * The worker has the ordinary desk tool, so it says "an attended session is needed" with the
 * one field it has for a judgement: any verdict other than info. Nothing else it sends is kept.
 */
export function unattendedReply(args: Record<string, unknown>): UnattendedReply {
  const body = typeof args.body === "string" ? args.body : "";
  const verdict = String(args.verdict ?? "info");
  return { body: body.startsWith(UNATTENDED_MARK) ? body.slice(UNATTENDED_MARK.length).replace(/^\n/, "") : body, needsAttended: verdict !== "info" && verdict !== "" };
}
