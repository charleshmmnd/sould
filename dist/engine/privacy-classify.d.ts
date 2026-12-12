/**
 * Sorting existing memories into privacy classes (1.0 shared memory).
 *
 * A remote agent reads nothing that has no class, and almost everything saved before 1.0 has
 * none. This file proposes a class for each such memory by plain word rules, so the owner can
 * see the numbers and samples first and then say which classes to apply. Nothing here changes
 * a record on its own.
 *
 * The rules lean one way on purpose: a record that mentions anything private is given the
 * private class even when it is mostly about work, and a record that matches nothing is left
 * unclassified, which keeps it away from remote agents. A wrong "legal" costs a remote agent
 * one work note; a wrong "business" would hand it something private.
 */
import type { PrivacyClass } from "./access.js";
export declare function suggestClass(text: string): {
    cls: PrivacyClass | "";
    why: string;
};
export interface Proposal {
    scanned: number;
    counts: Record<string, number>;
    samples: Record<string, string[]>;
    ids: Record<string, string[]>;
}
/** Fold a batch of unclassified rows into a running proposal. */
export declare function addToProposal(p: Proposal, rows: Array<{
    id: unknown;
    text?: unknown;
}>, samplesPer?: number): Proposal;
export declare const emptyProposal: () => Proposal;
