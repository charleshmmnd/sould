/**
 * Tracked obligations (Sould 1.0).
 *
 * Something that was asked for stays on record until somebody other than the one who did it has
 * checked it. An obligation survives a crash, a restart and a change of model because it is a
 * row, and every session of its owner is shown it again until it is verified.
 *
 * Rules, enforced here and in the write statements, not by good intentions:
 *   - Only the owner can claim it done, and a claim says what was done and what shows it.
 *   - Only a different agent can verify, and it verifies one claim, by that claim's id, at
 *     the revision it read. The owner's own session, attended or not, writes under the
 *     owner's name and so cannot. A verification says what was checked, what was expected
 *     and what was observed; one that copies the claim is refused.
 *   - Every change is one statement that checks the state, the revision and the claim it
 *     was decided on, so a decision made on an older state writes nothing.
 *   - Anyone can reopen a claimed or verified one by saying what regressed. History is kept,
 *     and a reopen ends the pending review and any approval asked for the older state.
 *   - It is dropped only with an approval Charles granted himself for this obligation at
 *     this revision (src/engine/owner.ts). Otherwise forgetting would be one tool call away.
 *   - Who asked is written by the agent that recorded it. "charles" there is a report, shown
 *     as not confirmed, never as his word.
 *   - Nothing here is ever deleted, and no amount of time closes one.
 *
 * Each claim puts its own review on the desk for the named verifier (src/engine/desk.ts), so
 * the other model is woken the way any review wakes it, and the review stays in its feed
 * until it is answered. The review belongs to that one claim: "agree" with evidence verifies
 * that claim only, "changes" or "disagree" reopens. An info reply, a wake or an
 * acknowledgment verifies nothing.
 *
 * Nothing here sends, publishes, deploys or spends.
 */
import { type DeskItem, type DeskStore } from "./desk.js";
export type ObligationStore = DeskStore;
export declare const OBLIGATION_STATES: readonly ["open", "claimed_done", "verified", "reopened", "dropped"];
export type ObligationStatus = (typeof OBLIGATION_STATES)[number];
/** The states in which its owner still owes work or an answer. */
export declare const OBLIGATION_OWED: readonly ObligationStatus[];
/** A claim nobody has verified after this long is shown to Charles. */
export declare const UNVERIFIED_ALERT_MS: number;
/** The three things a verification states. Different words from the claim prove nothing; these say what was done. */
export declare const VERIFY_LABELS: readonly ["Checked:", "Expected:", "Observed:"];
export interface ObligationEvent {
    what: "opened" | "claimed" | "verified" | "reopened" | "dropped";
    by: string;
    by_model?: string;
    at: string;
    note?: string;
    evidence?: string;
    /** On a claim: exactly what the claim covers (a version, a commit, a page address). The verification has to name it. */
    target?: string;
    /** On a claim: the proof criteria as they stood when it was made. */
    criteria?: string;
    /** A random id, so a writer can tell its own event from another's written in the same instant. */
    event_id: string;
}
export interface Obligation {
    id: string;
    title: string;
    /** What was asked, in the asker's words where they are known. */
    asked: string;
    /** Who asked: "charles" or an agent. Written by the agent that recorded it, so it is a note of origin, not proof. */
    asked_by: string;
    recorded_by: string;
    owner: string;
    project?: string;
    /** What proof completes it, written when it is opened. */
    evidence_required: string;
    status: ObligationStatus;
    history: ObligationEvent[];
    /** The number of events so far. Every change is decided on one revision and writes only if it still stands. */
    revision: number;
    /** The desk review asking for verification, when a claim has been made. */
    review_item?: string;
    verifier?: string;
    verified_by?: string;
    /** The id of the claim now waiting to be verified. A verification names it. */
    claim_id?: string;
    /** Who may read it: the same classes memories carry. The verifier must be allowed this class. */
    privacy: string;
    created_at?: unknown;
    updated_at?: unknown;
}
export interface ObligationActor {
    agent: string;
    model?: string;
}
export declare class ObligationError extends Error {
}
export declare function obligationOpen(store: ObligationStore, actor: ObligationActor, args: Record<string, unknown>): Promise<Obligation>;
export declare function obligationRead(store: ObligationStore, args: Record<string, unknown>): Promise<Obligation>;
export declare function obligationList(store: ObligationStore, args?: Record<string, unknown>): Promise<Obligation[]>;
/**
 * The owner says it is done. The claim is recorded and a review for the verifier goes on the
 * desk, so the other model is woken and can answer there.
 */
export declare function obligationClaim(store: ObligationStore, actor: ObligationActor, args: Record<string, unknown>): Promise<{
    obligation: Obligation;
    review: DeskItem;
}>;
/**
 * Why this text is not a verification, or "" when it is one. What can be checked in text is
 * checked: all three parts are there and each says something, the claim's target is named,
 * and it is not the claim copied. Whether the check was really made cannot be read from
 * text; that is why it is kept on record under the verifier's name and shown to the owner.
 */
export declare function verifyProblem(evidence: string, o: Obligation): string;
/** A different agent checked one claim. */
export declare function obligationVerify(store: ObligationStore, actor: ObligationActor, args: Record<string, unknown>): Promise<Obligation>;
/** It regressed, or the claim does not hold. Anyone can say so, with what they saw. */
export declare function obligationReopen(store: ObligationStore, actor: ObligationActor, args: Record<string, unknown>): Promise<Obligation>;
/** It will not be done. Only after Charles approved exactly this id and reason. */
export declare function obligationDrop(store: ObligationStore, actor: ObligationActor, args: Record<string, unknown>, opts?: {
    ownerApproved?: boolean;
}): Promise<Obligation>;
type Linked = DeskItem & {
    obligation?: unknown;
    claim_id?: unknown;
};
/**
 * Before a judging reply is written on a review that belongs to a claim: is it a verification
 * that can stand? Returns why not, or "". Checked first, so a refused agreement never shows on
 * the desk as one.
 */
export declare function obligationReplyProblem(store: ObligationStore, actor: ObligationActor, item: Linked, args: Record<string, unknown>): Promise<string>;
/**
 * A judging reply landed on a claim's review. "agree" verifies that claim and no other;
 * "changes" or "disagree" reopens. Returns what happened, or null when the reply changes
 * nothing (an info reply, another kind of item, a claim that is no longer the current one).
 */
export declare function obligationFromDeskReply(store: ObligationStore, actor: ObligationActor, item: Linked, args: Record<string, unknown>): Promise<{
    obligation: Obligation;
    outcome: "verified" | "reopened";
} | null>;
/**
 * A reply on the desk, in the order that cannot leave a false agreement.
 *
 * An agreement on a claim's review is two writes: the obligation becomes verified, and the
 * desk item becomes agreed. The obligation goes first. If that conditional write loses, the
 * reply is refused and nothing is on the desk. If the process dies after it and before the
 * desk write, the obligation is verified once, the review is still open in the verifier's
 * inbox, and answering again finishes the desk write without a second history entry. The
 * desk never says agreed while the claim is unverified.
 *
 * "changes" and "disagree" go the other way round: the desk reply first, then the reopen
 * (which closes the review). A death between them leaves the review open and the claim
 * pending, both true.
 */
export declare function deskReplyLinked(store: ObligationStore, actor: ObligationActor, args: Record<string, unknown>, hooks?: {
    between?: () => void | Promise<void>;
}): Promise<{
    item: DeskItem;
    done: {
        obligation: Obligation;
        outcome: "verified" | "reopened";
    } | null;
}>;
/**
 * Since when has a claim stood unverified, in milliseconds, or 0 when none does. The clock
 * starts at the first claim after the last verification, so claiming again does not reset it.
 */
export declare function unverifiedSince(o: Obligation): number;
/** Who asked, with "charles" marked as a report unless he confirmed it himself. */
export declare function askedBy(o: Obligation): string;
/** One line per obligation, for a list. */
export declare function obligationLine(o: Obligation): string;
/** The whole obligation, for reading. */
export declare function obligationFull(o: Obligation): string;
/**
 * What an agent is shown at the start of every session until its obligations are verified.
 * Short: ids, titles and what is owed next. Empty when nothing is owed.
 */
export declare function formatObligationContext(agent: string, all: Obligation[]): string;
export {};
