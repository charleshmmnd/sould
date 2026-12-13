/**
 * Readings (Sould 1.0): how the Command Center learns about things Sould cannot measure itself.
 *
 * A server, a GPU job, a deploy, a backup: Sould has no way to know a stranger's machines, so
 * it does not guess. Any local job (a timer, a cron line, a deploy script) writes one small
 * JSON file into ~/.sould/readings/. The Command Center shows what the file says and, above
 * all, how old it is.
 *
 * What this file guarantees:
 *   - A reading that stopped arriving is never shown as healthy. Past its own good_for_s it is
 *     stale, and the owner is told the collector went quiet.
 *   - A file that cannot be read or does not fit the shape is shown as unreadable, by name.
 *     It is never skipped in silence.
 *   - A backup with no verified restore is a warning, in those words, not a pass.
 *   - Nothing here writes, deletes or runs anything. Files only, on this machine only.
 */
export declare const READING_KINDS: readonly ["server", "gpu", "recording", "deploy", "backup", "other"];
export type ReadingKind = (typeof READING_KINDS)[number];
export declare const MAX_READING_BYTES: number;
export declare const MAX_READINGS = 24;
export declare const MAX_FACTS = 12;
/** A reading may ask to be trusted for at most a week, and for no less than a minute. */
export declare const MIN_GOOD_FOR_S = 60;
export declare const MAX_GOOD_FOR_S: number;
export interface ReadingFact {
    label: string;
    value: string;
}
export interface ReadingRow {
    file: string;
    name: string;
    kind: ReadingKind;
    /** The stable id of the source: one server, one site and environment, one backup set. It is the file's name. */
    id: string;
    /** fresh = inside good_for_s and ok; warn = fresh with a warning or ok false; stale = stopped arriving; unreadable = the file is there and cannot be used; missing = it was enrolled and its file is gone. */
    state: "fresh" | "warn" | "stale" | "unreadable" | "missing";
    at: string;
    ageS: number;
    goodForS: number;
    ok: boolean;
    summary: string;
    facts: ReadingFact[];
    warnings: string[];
    /** Why an unreadable file could not be used. */
    problem?: string;
}
export interface ReadingsResult {
    dir: string;
    rows: ReadingRow[];
    /** More files than are read: said, not hidden. */
    skipped: number;
    /** The enrollment ledger could not be read or written: missing sources may go unnoticed, so this is said. */
    ledgerProblem?: string;
}
/** Sources seen once stay expected until retired on purpose. Kept beside the readings. */
export declare const LEDGER = ".enrolled.json";
export interface Enrolled {
    kind: ReadingKind;
    name: string;
    first: string;
    last: string;
}
export declare function readingsDir(): string;
/** Check one parsed reading. Returns the row, or the reason it cannot be used. */
export declare function checkReading(raw: unknown, file: string, now: number): ReadingRow | string;
/** Read every reading in the folder. A missing folder is simply no readings. */
export declare function readReadings(opts?: {
    dir?: string;
    now?: number;
    enroll?: boolean;
}): ReadingsResult;
/** Retire a source on purpose: it stops being expected. Its file, if any, is left for the caller to remove. */
export declare function retireReading(id: string, dir?: string): boolean;
/** A length of time in the words the page uses. */
export declare function span(seconds: number): string;
