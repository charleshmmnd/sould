/**
 * desk MCP tool: the shared desk between the models that work on one memory.
 * The rules live in src/engine/desk.ts; this is the tool surface.
 */
import { accessFor } from "../engine/access.js";
import { DeskError, deskClaim, deskClose, deskFull, deskLine, deskList, deskPost, deskRead, deskReply, } from "../engine/desk.js";
const say = (text) => ({ content: [{ type: "text", text }] });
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
        if (restricted) {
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
            case "claim":
                return say(`Claimed.\n${deskLine(await deskClaim(store, actor, args))}`);
            case "reply": {
                const item = await deskReply(store, actor, args);
                const note = item.status === "needs_charles"
                    ? "\nThat was the last round. It now waits for Charles: show him both positions."
                    : "";
                return say(`Reply recorded.\n${deskLine(item)}${note}`);
            }
            case "close":
                return say(`Closed.\n${deskLine(await deskClose(store, actor, args))}`);
            default:
                return say(`Unknown desk action "${action}". Use post, list, read, claim, reply or close.`);
        }
    }
    catch (e) {
        if (e instanceof DeskError)
            return say(`Desk: ${e.message}`);
        throw e;
    }
}
