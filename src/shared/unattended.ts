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

export const UNATTENDED_TOOLS: ReadonlySet<string> = new Set(["desk"]);
export const UNATTENDED_DESK_ACTIONS: ReadonlySet<string> = new Set(["read", "reply"]);
export const UNATTENDED_MARK = "[unattended session, desk only: no files, commands or memory were used]";
/** Statuses in which nothing is started and no unattended reply is taken. */
export const UNATTENDED_CLOSED_STATES: ReadonlySet<string> = new Set(["closed", "needs_charles", "agreed"]);

export interface UnattendedPin { item: string; request: number }

export function isUnattended(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.SOULD_UNATTENDED === "1";
}

/** The one item and request this session was started for. A missing or damaged pin allows nothing. */
export function unattendedPin(env: NodeJS.ProcessEnv = process.env): UnattendedPin | null {
  const item = String(env.SOULD_UNATTENDED_ITEM ?? "");
  const request = Number(env.SOULD_UNATTENDED_REQUEST ?? "");
  if (!/^desk_item:[A-Za-z0-9_]+$/.test(item) || !Number.isInteger(request) || request < 0) return null;
  return { item, request };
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

/** The arguments as they are sent on: a reply is marked as unattended, once, and judges nothing. */
export function unattendedArgs(args: Record<string, unknown>): Record<string, unknown> {
  if (args.action !== "reply") return { action: args.action, id: args.id };
  const body = typeof args.body === "string" ? args.body : "";
  return { action: "reply", id: args.id, verdict: "info", body: body.startsWith(UNATTENDED_MARK) ? body : `${UNATTENDED_MARK}\n${body}` };
}
