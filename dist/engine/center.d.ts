/**
 * The Command Center's reading of the system (Sould 1.0).
 *
 * One call gathers what the page shows, from records only. Each source is read by itself and
 * answers with its own state: a source that could not be read says so and carries no numbers,
 * so an outage is never drawn as "nothing pending". Nothing here is estimated, and nothing is
 * a percentage of progress.
 *
 * Two depths. Without the owner's session: counts and the machine's health, nothing that
 * quotes a title, a request or evidence. With it: the details.
 *
 * It reads. It changes nothing.
 */
import { type DeskStore } from "./desk.js";
import { type MachineReading } from "./resources.js";
import { type ReadingRow } from "./readings.js";
export type CenterStore = DeskStore;
/** One source's answer: read, with its data, or not read, with why. */
export type Source<T> = ({
    ok: true;
    at: string;
} & T) | {
    ok: false;
    at: string;
    error: string;
};
export interface CenterNeed {
    kind: "approval" | "desk" | "obligation" | "waker" | "machine" | "reading";
    id?: string;
    text: string;
    since?: string;
    next: string;
}
export interface CenterDeskRow {
    id: string;
    kind: string;
    title: string;
    status: string;
    author: string;
    to: string;
    rounds: number;
    replies: number;
    lastBy: string;
    turn: string;
    updated: string;
    obligation?: string;
}
export interface CenterObligationRow {
    id: string;
    title: string;
    status: string;
    owner: string;
    askedBy: string;
    verifier: string;
    revision: number;
    updated: string;
    unverifiedSince: string;
    overdue: boolean;
    last?: {
        what: string;
        by: string;
        at: string;
        evidence: string;
    };
    review?: string;
}
/** How long an outside agent may leave work it was told about unread before the owner is shown it. */
export declare const SILENT_AFTER_MS: number;
export interface CenterAgentRow {
    agent: string;
    lastDeskWrite: string;
    openForIt: number;
    owes: number;
    toVerify: number;
    lastKeyCall: string;
    lastTold: string;
}
export interface CenterSnapshot {
    at: string;
    detail: boolean;
    approvals: Source<{
        pending: number;
        rows?: Array<{
            id: string;
            kind: string;
            shown: string;
            note: string;
            by: string;
            asked: string;
        }>;
    }>;
    desk: Source<{
        open: number;
        plain: number;
        needsCharles: number;
        reviews: number;
        disputed: number;
        agreed: number;
        rows?: CenterDeskRow[];
        done?: CenterDeskRow[];
    }>;
    obligations: Source<{
        owed: number;
        open: number;
        reopened: number;
        claimed: number;
        overdue: number;
        verified: number;
        dropped: number;
        rows?: CenterObligationRow[];
        done?: CenterObligationRow[];
    }>;
    agents: Source<{
        rows: CenterAgentRow[];
    }>;
    memory: Source<{
        total: number;
        byAuthor: Array<{
            author: string;
            n: number;
        }>;
        disputed: number;
        corrections7d: number;
    }>;
    waker: Source<{
        stopped: boolean;
        generation: number;
    }>;
    machine: Source<{
        reading: MachineReading;
    }>;
    /** What local jobs reported about things Sould cannot measure itself: a server, a GPU job, a deploy, a backup. */
    readings: Source<{
        fresh: number;
        warn: number;
        stale: number;
        unreadable: number;
        missing: number;
        skipped: number;
        rows: Array<Pick<ReadingRow, "id" | "name" | "kind" | "state" | "at" | "ageS" | "goodForS"> & Partial<ReadingRow>>;
    }>;
    needs: CenterNeed[];
    /** Sources that are part of the plan and have no reading inside Sould. Said, never faked. */
    notConnected: string[];
}
export declare function centerSnapshot(store: CenterStore, opts?: {
    detail?: boolean;
    now?: number;
    machine?: () => MachineReading;
    keyAgents?: string[];
    readingsDir?: string;
}): Promise<CenterSnapshot>;
