/**
 * obligation MCP tool: work that stays owed until a different agent has verified it.
 * The rules live in src/engine/obligations.ts; this is the tool surface.
 */
import { accessFor } from "../engine/access.js";
import { deskLine } from "../engine/desk.js";
import { ObligationError, obligationClaim, obligationDrop, obligationFull, obligationLine, obligationList, obligationOpen, obligationRead, obligationReopen, obligationVerify, } from "../engine/obligations.js";
import { OwnerError } from "../engine/owner.js";
import { ownerCheck } from "./owner.js";
const say = (text) => ({ content: [{ type: "text", text }] });
export async function handleObligation(state, session, args) {
    const store = state.store;
    if (!store.isAvailable())
        return say("The memory database is not reachable, so obligations cannot be read or written right now.");
    // An access key reaches obligations only through the desk review a claim leaves for it.
    if (session.scope || !accessFor(session.agent).all)
        return say("Obligations: an agent outside this machine verifies through the desk review addressed to it (reply agree with evidence, or changes).");
    const actor = { agent: session.agent, model: session.agentModel || undefined };
    const action = String(args.action ?? "list");
    try {
        switch (action) {
            case "open":
                return say(`Opened. It stays owed until a different agent verifies it.\n${obligationLine(await obligationOpen(store, actor, args))}`);
            case "list": {
                const items = await obligationList(store, { status: args.status, owner: args.mine === true ? session.agent : args.owner });
                if (items.length === 0)
                    return say("No obligations for that filter.");
                return say([`${items.length} ${items.length === 1 ? "obligation" : "obligations"}:`, ...items.map(obligationLine)].join("\n"));
            }
            case "read":
                return say(obligationFull(await obligationRead(store, args)));
            case "claim": {
                const out = await obligationClaim(store, actor, args);
                return say(`Claim recorded. It is NOT done until ${out.obligation.verifier} verifies it.\n${obligationLine(out.obligation)}\nThe review for ${out.obligation.verifier} is on the desk:\n${deskLine(out.review)}`);
            }
            case "verify":
                return say(`Verified.\n${obligationLine(await obligationVerify(store, actor, args))}`);
            case "reopen":
                return say(`Reopened. It is owed again.\n${obligationLine(await obligationReopen(store, actor, args))}`);
            case "drop": {
                let ownerApproved = false;
                if (typeof args.approval_id === "string" && args.approval_id.trim()) {
                    const o = await obligationRead(store, args);
                    if (o.status === "dropped" || o.status === "verified")
                        throw new ObligationError(`${o.id} is ${o.status}`);
                    ownerApproved = (await ownerCheck(state, session, args, "drop_obligation", { id: o.id, reason: typeof args.reason === "string" ? args.reason : "", revision: o.revision })).confirmed;
                    args = { ...args, revision: o.revision };
                }
                return say(`Dropped, by Charles's approval.\n${obligationLine(await obligationDrop(store, actor, args, { ownerApproved }))}`);
            }
            default:
                return say(`Unknown obligation action "${action}". Use open, list, read, claim, verify, reopen or drop.`);
        }
    }
    catch (e) {
        if (e instanceof ObligationError)
            return say(`Obligation: ${e.message}`);
        if (e instanceof OwnerError)
            return say(`Obligation: not dropped. Owner approval: ${e.message}`);
        throw e;
    }
}
