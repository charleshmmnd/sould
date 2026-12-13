/**
 * Owner approvals (Sould 1.0).
 *
 * Before this, an agent proved Charles had approved something by saying so: a
 * `charles_confirmed: true` flag or his words typed into `charles_said`. Any agent could write
 * either. A claim is not an approval.
 *
 * Now an approval is a record only the owner can grant:
 *   - an agent asks for approval of one exact action (its kind and its content);
 *   - the owner reads that exact content on the owner page and approves or denies it with a
 *     passphrase only he knows. Only a salted hash of the passphrase is kept on disk;
 *   - the tool that does the action checks the approval against what it is about to do. An
 *     approval for different content, a denied or expired one, or one already used, is refused.
 *
 * What this does not do: every local agent runs as the owner's own account, so a program that
 * set out to cheat could rewrite the hash file or the database. This closes the door that was
 * standing open (a text field) and makes any other way in a deliberate break-in that leaves the
 * approval record missing. It is not a defence against a hostile program on his own account.
 */
export interface OwnerStore {
    isAvailable(): boolean;
    queryFirst<T>(sql: string, bindings?: Record<string, unknown>): Promise<T[]>;
    queryExec(sql: string, bindings?: Record<string, unknown>): Promise<void>;
}
export declare class OwnerError extends Error {
}
export declare const APPROVAL_KINDS: readonly ["confirm_memory", "replace_belief", "privacy_apply", "desk_decision", "connect_app", "issue_key", "drop_obligation"];
export type ApprovalKind = (typeof APPROVAL_KINDS)[number];
export type ApprovalStatus = "pending" | "granted" | "denied" | "used";
/** A request nobody answered, and a grant nobody used, both lapse after this long. */
export declare const APPROVAL_TTL_MS: number;
export declare const PASSPHRASE_MIN = 10;
export declare const MAX_BAD_TRIES = 5;
export declare const LOCK_MS: number;
export interface Approval {
    id: string;
    kind: ApprovalKind;
    digest: string;
    /** The exact content the owner is shown, made here from the action and never from the agent's description. */
    shown: string;
    /** The action's content in its fixed form, kept so a granted approval can be redeemed as it stands. */
    content?: Record<string, unknown>;
    /** The asking agent's own note on why. Shown to the owner, labelled as the agent's words. */
    note?: string;
    requested_by: string;
    status: ApprovalStatus;
    created_at?: unknown;
    decided_at?: unknown;
    expires_at: number;
    used_by?: string;
}
/**
 * The content of an action in one fixed form, so the request and the later use produce the same
 * digest or the approval does not fit. Whitespace is folded: an approval should not fail on a
 * line break, and should not pass on a changed word.
 */
export declare function actionContent(kind: ApprovalKind, args: Record<string, unknown>): Record<string, unknown>;
export declare function digestOf(kind: ApprovalKind, content: Record<string, unknown>): string;
/** What the owner reads before he decides. Built from the content itself. */
export declare function describe(kind: ApprovalKind, c: Record<string, unknown>): string;
/** The owner's passphrase, kept only as a salted scrypt hash in a file his account alone can read. */
export declare class OwnerKey {
    private now;
    private bad;
    private lockedUntil;
    readonly file: string;
    constructor(dir: string, now?: () => number);
    private read;
    isSet(): boolean;
    setAt(): string;
    /** Short print of the stored hash, so the owner can see on his page if it was ever replaced. */
    fingerprint(): string;
    private hash;
    /** Set it the first time, or change it with the current one. */
    set(next: string, current?: string): void;
    lockedFor(): number;
    /** True only for the right passphrase. Five wrong tries lock checking for fifteen minutes. */
    check(pass: string): boolean;
}
/** An agent asks. Nothing is approved by asking. */
export declare function approvalRequest(store: OwnerStore, agent: string, args: Record<string, unknown>, now?: number): Promise<Approval>;
export declare function approvalRead(store: OwnerStore, idRaw: unknown): Promise<Approval>;
export declare function approvalList(store: OwnerStore, status?: ApprovalStatus | "all"): Promise<Approval[]>;
/** The owner answers. The passphrase is checked here, in the process that keeps the records. */
export declare function approvalDecide(store: OwnerStore, key: OwnerKey, args: {
    id: unknown;
    decision: unknown;
    passphrase: unknown;
}, now?: number): Promise<Approval>;
/**
 * A tool is about to do something that needs Charles. It hands over the approval id and what it
 * is about to do. The approval is spent only if it was granted for exactly that, and only once.
 */
export declare function approvalUse(store: OwnerStore, agent: string, idRaw: unknown, kind: ApprovalKind, args: Record<string, unknown>, now?: number): Promise<Approval>;
/**
 * Spend a granted approval for exactly the content kept on it, and hand that content back.
 * For actions done outside the tools (the gateway issuing an access key): the caller cannot
 * bring its own version of what was approved.
 */
export declare function approvalRedeem(store: OwnerStore, agent: string, idRaw: unknown, kind: ApprovalKind, now?: number): Promise<{
    approval: Approval;
    content: Record<string, unknown>;
}>;
export declare function approvalLine(a: Approval): string;
