/**
 * The owner page (Sould 1.0): where Charles sets his passphrase and answers approval requests.
 *
 * The gateway only draws the page and carries his answers. The passphrase is checked in the
 * daemon, next to the records (src/engine/owner.ts). Nothing is listed before the passphrase is
 * right, because this page may one day sit behind a public address.
 */
export type OwnerCall = (args: Record<string, unknown>) => Promise<Record<string, unknown>>;
export declare const OWNER_SESSION_MS: number;
/** Open owner sessions: a random handle in the page, the passphrase kept in memory only, for fifteen minutes. */
export declare class OwnerSessions {
    private now;
    private open;
    constructor(now?: () => number);
    start(pass: string): string;
    pass(id: string): string;
    end(id: string): void;
}
export declare function setupPage(codeFile: string, message?: string): string;
export declare function lockPage(message?: string, good?: boolean): string;
export declare function deskPage(session: string, data: Record<string, unknown>, message?: string, good?: boolean): string;
