/**
 * desk MCP tool: the shared desk between the models that work on one memory.
 * The rules live in src/engine/desk.ts; this is the tool surface.
 */
import { accessFor } from "../engine/access.js";
import { DeskError, deskAttach, deskClaim, deskClose, deskFull, deskLine, deskList, deskPost, deskRead, deskReply, } from "../engine/desk.js";
import { obligationFromDeskReply, obligationReplyProblem } from "../engine/obligations.js";
import { ownerCheck } from "./owner.js";
import { OwnerError } from "../engine/owner.js";
const say = (text) => ({ content: [{ type: "text", text }] });
/** A refusal on an access key, marked so the access record shows it as one. */
const refuse = (text) => ({ content: [{ type: "text", text }], details: { access: "refused" } });
export async function handleDesk(state, session, args) {
    const store = state.store;
    if (!store.isAvailable())
        return say("The memory database is not reachable, so the desk cannot be read or written right now.");
    const actor = { agent: session.agent, model: session.agentModel || undefined };
    const action = String(args.action ?? "list");
    // 1.0 access: an agent without full access sees only desk items left for it or written by
    // it. A desk item can quote anything, so the rest of the desk is not its to read.
    const restricted = !accessFor(session.agent).all;
    try {
        // 1.0 access keys: only the desk items named on the key, and only to list, read and reply.
        if (session.scope) {
            const allowed = session.scope.desk;
            const standing = session.scope.standing === true;
            if (action === "list") {
                const items = [];
                for (const id of allowed) {
                    try {
                        items.push(await deskRead(store, { id }));
                    }
                    catch (e) {
                        if (!(e instanceof DeskError))
                            throw e;
                    }
                }
                if (standing) {
                    // A standing key also sees what is addressed to its agent by name. Never the rest.
                    const mine = await deskList(store, actor, { status: typeof args.status === "string" ? args.status : "", addressed_to: session.agent });
                    for (const item of mine)
                        if (item.to === session.agent && !items.some((i) => i.id === item.id))
                            items.push(item);
                }
                return { ...say(items.length ? [`${items.length} desk ${items.length === 1 ? "item" : "items"} on this access key:`, ...items.map(deskLine)].join("\n") : "This access key covers no desk items."), details: { ids: items.map((i) => i.id) } };
            }
            if (action !== "read" && action !== "reply")
                return refuse(`Desk: this access key can only list, read and reply on ${standing ? `desk items addressed to ${session.agent}` : "the desk items named on it"}.`);
            const id = typeof args.id === "string" ? args.id.trim() : "";
            let covered = allowed.includes(id);
            if (!covered && standing && /^desk_item:[a-zA-Z0-9_]+$/.test(id)) {
                try {
                    covered = (await deskRead(store, { id })).to === session.agent;
                }
                catch (e) {
                    if (!(e instanceof DeskError))
                        throw e;
                }
            }
            if (!covered)
                return refuse(`Desk: this access key does not cover ${id || "that item"}.`);
        }
        else if (restricted) {
            if (action === "list")
                args = { ...args, mine: false, restricted_to: session.agent };
            else if (action !== "post") {
                const item = await deskRead(store, args);
                if (item.author !== session.agent && item.to !== session.agent) {
                    return say(`Desk: ${item.id} was not left for ${session.agent}.`);
                }
            }
        }
        switch (action) {
            case "post": {
                const item = await deskPost(store, actor, args);
                return say(`Posted.\n${deskLine(item)}`);
            }
            case "list": {
                const items = await deskList(store, actor, args);
                if (items.length === 0)
                    return say("The desk is empty for that filter.");
                const waiting = items.filter((i) => i.status === "needs_charles").length;
                return say([
                    `${items.length} desk ${items.length === 1 ? "item" : "items"}${waiting ? `, ${waiting} waiting for Charles` : ""}:`,
                    ...items.map(deskLine),
                ].join("\n"));
            }
            case "read":
                return say(deskFull(await deskRead(store, args)));
            case "attach":
                return say(`Attached.\n${deskFull(await deskAttach(store, actor, args))}`);
            case "withdraw":
                return say(`Withdrawn.\n${deskFull(await deskAttach(store, actor, args, true))}`);
            case "claim":
                return say(`Claimed.\n${deskLine(await deskClaim(store, actor, args))}`);
            case "reply": {
                // A review that asks for an obligation's verification: an agreement that cannot stand
                // as one is refused before it is written, and one that stands verifies that claim.
                const before = await deskRead(store, args);
                const problem = await obligationReplyProblem(store, actor, before, args);
                if (problem)
                    return session.scope ? refuse(`Desk: not recorded. ${problem}`) : say(`Desk: not recorded. ${problem}`);
                const item = await deskReply(store, actor, args);
                const done = await obligationFromDeskReply(store, actor, before, args);
                const note = item.status === "needs_charles"
                    ? "\nThat was the last round. It now waits for Charles: show him both positions."
                    : "";
                const owed = done ? `\n${done.obligation.id} is now ${done.outcome}.` : "";
                return say(`Reply recorded.\n${deskLine(item)}${note}${owed}`);
            }
            case "close": {
                // Closing something that waits for Charles spends an approval he granted for this exact
                // item and resolution. It is checked before the approval is spent, so a close that
                // would fail for another reason does not waste it.
                let ownerApproved = false;
                if (typeof args.approval_id === "string" && args.approval_id.trim()) {
                    const item = await deskRead(store, args);
                    if (item.status === "closed")
                        throw new DeskError(`${item.id} is already closed`);
                    const content = { id: item.id, resolution: typeof args.resolution === "string" ? args.resolution : "" };
                    ownerApproved = (await ownerCheck(state, session, args, "desk_decision", content)).confirmed;
                }
                return say(`Closed.\n${deskLine(await deskClose(store, actor, args, { ownerApproved }))}`);
            }
            default:
                return say(`Unknown desk action "${action}". Use post, list, read, attach, withdraw, claim, reply or close.`);
        }
    }
    catch (e) {
        if (e instanceof DeskError)
            return session.scope ? refuse(`Desk: ${e.message}`) : say(`Desk: ${e.message}`);
        if (e instanceof OwnerError)
            return say(`Desk: not closed. Owner approval: ${e.message}`);
        throw e;
    }
}
