/**
 * Sealed notes (Sould 1.0): test secrets, check phrases and answer keys.
 *
 * A sealed note is kept in its own table, never in `memory`. It has no embedding, and no
 * search, briefing, recalled-context block, handoff, extraction or consolidation pass reads
 * that table, so its content cannot turn up in an automatic briefing. It is read in exactly
 * one way: by id, by a party the owner gave that id to (an access key that names it, or a
 * desk item it is attached to), under the same privacy check as any memory.
 *
 * It is written from the command line (scripts/seal-note.mjs), from a file or generated on
 * the spot, so the content never passes through a conversation that is itself remembered.
 */
export interface SealedStore {
    isAvailable(): boolean;
    queryFirst<T>(sql: string, bindings?: Record<string, unknown>): Promise<T[]>;
}
export declare class SealedError extends Error {
}
export declare const SEALED_MAX = 8000;
export declare const SEALED_ID: RegExp;
export declare function sealWrite(store: SealedStore, args: {
    text?: unknown;
    privacy?: unknown;
    author?: unknown;
    label?: unknown;
}): Promise<{
    id: string;
    privacy: string;
    chars: number;
}>;
/** Stop a sealed note being read by anyone. The row stays, marked inactive. */
export declare function sealRetire(store: SealedStore, idRaw: unknown): Promise<boolean>;
/** The labels of sealed notes, never their text. */
export declare function sealList(store: SealedStore): Promise<Array<{
    id: string;
    label: string;
    privacy: string;
    author: string;
    active: boolean;
}>>;
