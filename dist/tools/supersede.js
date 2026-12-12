/**
 * supersede MCP tool — explicit stale-knowledge correction.
 *
 * Lets users/bots say "this thing we believed is no longer true — here is
 * the new version." The substrate:
 *   1. Embeds the old text, finds the top-N concepts whose embedding
 *      matches (via linkSupersedesEdges threshold)
 *   2. Writes a new memory node with the correction text (category
 *      "correction", importance 9)
 *   3. Creates supersedes edges: correction_memory → stale_concept
 *   4. Decays the stability of each superseded concept so it loses
 *      priority in recall
 *
 * This is the explicit, structured alternative to letting the daemon
 * detect corrections from transcript text — useful when the bot KNOWS
 * a belief is stale and wants to mark it definitively rather than hope
 * the extractor catches it.
 */
import { commitKnowledge } from "../engine/commit.js";
import { ownerCheck } from "./owner.js";
import { OwnerError } from "../engine/owner.js";
export async function handleSupersede(state, session, args) {
    const oldText = String(args.old_text ?? "").trim();
    const newText = String(args.new_text ?? "").trim();
    if (!oldText || !newText) {
        return { content: [{ type: "text", text: "Error: both `old_text` (stale belief) and `new_text` (correction) are required." }] };
    }
    const importance = typeof args.importance === "number" ? args.importance : 9;
    // Replacing another agent's record takes an approval Charles granted for these exact texts.
    let owner = { confirmed: false };
    try {
        owner = await ownerCheck(state, session, args, "replace_belief", { old_text: oldText, new_text: newText });
    }
    catch (e) {
        if (e instanceof OwnerError)
            return { content: [{ type: "text", text: `Nothing changed. Owner approval: ${e.message}` }] };
        throw e;
    }
    // v0.7.81: migrated to commitKnowledge({ kind: "correction" }) — one
    // helper now writes the correction memory, resolves the target by
    // cosine on oldText, seals the supersedes edge, and runs decay. The
    // previous two-step (commitKnowledge memory + linkSupersedesEdges) is
    // retired along with src/engine/supersedes.ts in this release.
    const result = await commitKnowledge(state, {
        kind: "correction",
        text: `CORRECTION: ${newText} (replaces: ${oldText})`,
        oldText,
        importance,
        sessionId: session.sessionId,
        provenance: session.agent
            ? { author: session.agent, authorModel: session.agentModel || undefined,
                verified: args.verified === true, evidence: typeof args.evidence === "string" ? args.evidence.slice(0, 2000) : undefined,
                charlesConfirmed: owner.confirmed }
            : undefined,
    });
    const correctionMemId = result.id;
    if (!correctionMemId) {
        return { content: [{ type: "text", text: "Error: failed to write correction memory." }] };
    }
    const superseded = result.supersededIds?.length ?? 0;
    const skipped = result.skippedByGuard ?? [];
    const disputed = result.disputedIds ?? [];
    return {
        content: [{
                type: "text",
                text: JSON.stringify({
                    ok: true,
                    correction_memory_id: correctionMemId,
                    superseded_concepts: superseded,
                    superseded_ids: result.supersededIds ?? [],
                    // 2026-06-09: candidates above threshold that the long-body collateral
                    // guard excluded — verify nothing legitimate was skipped; if one IS the
                    // intended target, re-run with old_text matching its content exactly.
                    ...(skipped.length > 0 ? { skipped_by_guard: skipped } : {}),
                    // 1.0: records another agent wrote are never replaced by this call. They stay,
                    // marked disputed beside this correction, until that author agrees or Charles decides.
                    ...(disputed.length > 0 ? { disputed_ids: disputed } : {}),
                    message: disputed.length > 0
                        ? `Kept as a dispute, not replaced: ${disputed.length} record(s) were written by another agent. Both versions now recall as disputed. Settle it on the desk (post a review for the other agent) or ask Charles with owner_approval (kind replace_belief, the same old_text and new_text) and re-run with the approval_id he grants.`
                        : superseded === 0
                            ? (skipped.length > 0
                                ? "No target superseded: the only candidates above threshold were long-form items that merely reference the old_text (see skipped_by_guard). If one is the real target, re-run with old_text matching its content exactly."
                                : "Correction stored but no concepts matched the old text above threshold — consider rephrasing the old_text to better match existing concept content.")
                            : `Marked ${superseded} item${superseded === 1 ? "" : "s"} as superseded.`
                                + (skipped.length > 0
                                    ? ` Left ${skipped.length} related item${skipped.length === 1 ? "" : "s"} untouched (see skipped_by_guard). If one of those is also stale, call supersede again with old_text matching its content exactly.`
                                    : ""),
                }, null, 2),
            }],
    };
}
