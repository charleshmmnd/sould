/**
 * The daemon already authorizes a normal read. Only shorten the text returned to an
 * unattended client, which cannot open a result spilled to disk. A cursor is a text
 * position inside that same read, never an item id or a substitute for wake.check.
 */
export declare const WAKE_BYTES: number;
export declare function wakePage(raw: string, revision: number, request: number, cursor?: unknown): {
    text: string;
    next: string | undefined;
    fragment: string;
};
