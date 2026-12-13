/**
 * Receiving one file from an agent on an access key (Sould 1.0, switched off unless the gateway
 * is started with SOULD_GATEWAY_FILES=1).
 *
 * ChatGPT can hand a tool a file: the tool lists the input in _meta["openai/fileParams"], and at
 * call time the value is { download_url, file_id, mime_type?, file_name? }. This tool takes one
 * PNG for one named place ("slot") on one desk item and keeps it in a staging folder on this
 * computer. Nothing here publishes, moves or opens the file.
 *
 * What holds it in:
 *   - The switch is off by default, and with it off the tool is not listed and not callable.
 *   - A separate grant, written on this computer, names the key, the desk item and the slots.
 *     The key's own scope is not changed. No grant, no tool.
 *   - The desk item must be open and addressed to the key's agent when the call arrives, and
 *     again just before the file is kept.
 *   - The call is written to the access record before anything is fetched. No record, no fetch.
 *   - The address must be HTTPS on a trusted file host, public, and not a redirect. The address
 *     is never logged or returned: only its host name is.
 *   - The file must be a PNG within the size limit. If the caller gives a SHA-256 it must match.
 *   - The server chooses where the file goes. A slot is never overwritten with different bytes;
 *     the same bytes again get the first receipt back.
 */
export declare const FILE_TOOL_NAME = "desk_file";
export declare const FILE_MAX_BYTES: number;
export declare const SLOT_RE: RegExp;
/** Hosts a file address may be on. A name matches itself and anything under it. */
export declare const TRUSTED_FILE_HOSTS: readonly string[];
/** The tool as an agent sees it. The file input follows OpenAI's "Define file inputs" rules exactly. */
export declare function fileTool(): Record<string, unknown>;
export interface FileGrant {
    key: string;
    item: string;
    slots: string[];
    grantedAt: number;
}
/** The grants file beside the keys. Written only from the command line on this computer. */
export declare class FileGrants {
    readonly file: string;
    /** Every grant and withdrawal, one timed line each, so "when was it withdrawn" has an exact answer. */
    readonly history: string;
    constructor(dir: string);
    private note;
    list(): FileGrant[];
    forKey(key: string | undefined): FileGrant[];
    allows(key: string | undefined, item: string, slot: string): boolean;
    grant(key: string, item: string, slots: string[]): FileGrant;
    revoke(key: string, item?: string): number;
}
export interface Fetched {
    status: number;
    body: Buffer;
    tooLarge: boolean;
}
export type FileGet = (url: string, maxBytes: number) => Promise<Fetched>;
export declare function trustedHost(host: string, trusted?: readonly string[]): boolean;
/** The real download: HTTPS, a trusted host, every resolved address public, no redirect, a size ceiling. */
export declare const safeGet: FileGet;
/** What the access record says about one hand-over: the attempt before the fetch, then how it ended. */
export type FileOutcome = "attempt" | "kept" | "duplicate" | "not kept" | "refused";
export interface FileDeps {
    /** The gateway's folder: grants live in it, and the staging folder is under it. */
    dir: string;
    grants: FileGrants;
    get: FileGet;
    /** Is this desk item open and addressed to this agent right now? Asked of the daemon. */
    itemOpenFor: (agent: string, scope: unknown, item: string) => Promise<boolean>;
    /** Write the call to the access record. Throws when it could not be written. */
    record: (agent: string, scope: unknown, item: string, slot: string, outcome: FileOutcome) => Promise<void>;
    log?: (m: string) => void;
    trusted?: readonly string[];
    maxBytes?: number;
}
/** A failure named by its kind only. An error's own text can carry the address it failed on, so it is never logged. */
export declare function failureKind(e: unknown): string;
export type FileResult = "kept" | "duplicate" | "refused";
export declare const FILE_UNRECORDED = "This access key's call could not be recorded, so nothing was fetched or kept. Try again shortly.";
/** Where a slot's file is kept. The caller never chooses or sees this path. */
export declare function stagedPath(dir: string, item: string, slot: string): string;
/** One hand-over, start to finish. Every refusal leaves the staging folder exactly as it was. */
export declare function receiveFile(deps: FileDeps, keyName: string | undefined, agent: string, scope: unknown, args: Record<string, unknown>): Promise<{
    content: {
        type: "text";
        text: string;
    }[];
    structuredContent: {
        result: FileResult;
    };
    isError: boolean;
}>;
