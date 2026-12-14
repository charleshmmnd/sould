/**
 * Who may read what (Sould 1.0 shared memory).
 *
 * The memory holds a business, a family, a court case and a bank balance in one graph. When
 * more than one model reads it, and one of them reaches it from outside the machine, the owner
 * decides what each one sees. This file is that decision in code form.
 *
 * Every memory may carry a privacy class. The owner's policy file (~/.sould/access.json) says
 * which classes each agent may read. Defaults, used when the file says nothing about an agent:
 *   - claude-code and codex run on the owner's machine and read everything, as before.
 *   - any other agent (one that arrives over the network, such as ChatGPT) reads only records
 *     classed general or business, and nothing that has no class yet. A record nobody has
 *     classified is not assumed to be safe to share.
 *
 * The check is applied where results leave the daemon, so it holds whatever the search did.
 */
export declare const PRIVACY_CLASSES: readonly ["general", "business", "personal", "family", "legal", "financial"];
export type PrivacyClass = (typeof PRIVACY_CLASSES)[number];
/** Agents that run on the owner's machine with the owner's own file access. */
export declare const LOCAL_AGENTS: ReadonlySet<string>;
/** The tools an agent without full access may call. Each one applies the access check itself. */
export declare const RESTRICTED_AGENT_TOOLS: ReadonlySet<string>;
export interface AgentAccess {
    /** True: no filtering at all (the pre-1.0 behaviour). */
    all: boolean;
    classes: ReadonlySet<string>;
    /** May this agent read a record that has no privacy class yet? */
    unclassified: boolean;
}
export interface AccessPolicyFile {
    agents?: Record<string, {
        classes?: string[];
        unclassified?: boolean;
    }>;
}
export declare function cleanPrivacy(v: unknown): PrivacyClass | "";
/** @internal test hook */
export declare function _resetAccessCache(): void;
export declare function loadPolicy(now?: number): AccessPolicyFile;
export declare function accessFor(agent: string, policy?: AccessPolicyFile): AgentAccess;
/**
 * What a searching key may read for its agent. The owner's policy for that agent, but never
 * "everything": a key is an outside reader, so a policy of "*" or a local agent's name falls back
 * to the remote default, and a record with no privacy class is never handed to a key.
 */
export declare function keySearchAccess(agent: string, policy?: AccessPolicyFile): AgentAccess;
/** May an agent with this access read a record of this privacy class ("" = not classified)? */
export declare function mayRead(access: AgentAccess, privacy: string | undefined | null): boolean;
/**
 * 1.0 access keys: a key the owner issued for one narrow job reads only the memories and desk
 * items named on it, whatever privacy class they carry, and nothing else at all.
 */
export interface KeyReads {
    classes: PrivacyClass[];
    unclassified?: boolean;
    history?: boolean;
    knowledge?: boolean;
}
export interface KeyScope {
    memories: string[];
    desk: string[];
    /**
     * A standing key: besides what is named above, it may list, read and reply on desk items
     * addressed to its agent, and read the memories attached to those items (see deskShared).
     */
    standing?: boolean;
    /**
     * A searching key (1.0.8): recall also searches the memories the owner's access policy lets
     * its agent read, by privacy class, exactly as it would for that agent connected as an app.
     * It stays read-only: memories only, no conversation turns, files, concepts or neighbours,
     * and nothing that has no privacy class.
     */
    search?: boolean;
    /**
     * What the owner chose to open to this key (1.0.10), each part chosen separately: which
     * privacy classes of memory, memories with no class, conversation history, and the rest of
     * the graph (concepts, files, reflections, reasoning notes, skills). When present it decides
     * the key's search on its own; the access policy file is not consulted. A record that
     * mentions a credential is held back whatever is chosen (see mentionsCredential).
     */
    reads?: KeyReads;
    /** Privacy classes this key may save new imported memories in (1.0.10). Always inside reads.classes. */
    writes?: PrivacyClass[];
    /** The key's name, carried so every call on it can be written to the access record. */
    key?: string;
}
export declare const KEY_SCOPE_MAX = 20;
/**
 * Reads a scope off a call. Anything that is present but not a well-formed scope becomes the
 * empty scope (reads nothing), never "no scope": a damaged limit must not turn into no limit.
 */
export declare function cleanScope(raw: unknown): KeyScope | undefined;
/** The tools a scoped key may call. */
export declare const SCOPED_KEY_TOOLS: ReadonlySet<string>;
/** The tools this key may call: the two every key has, plus import_memories on a key that may save. */
export declare function keyTools(scope: KeyScope | undefined): ReadonlySet<string>;
/** What a key's search may read: the owner's choices on the key when it has them, else the searching-key rule. */
export declare function keyReadAccess(scope: KeyScope, agent: string): AgentAccess;
/** Limits on what a key that may save can save (1.0.10). */
export declare const KEY_IMPORT_PER_DAY = 20;
export declare const KEY_IMPORT_MAX_CHARS = 2000;
/**
 * True when a record mentions a credential or contains something shaped like one. Such a record
 * is never handed to an access key, whatever the key's flags and whatever class the record has.
 * It leans far toward yes on purpose: a work note withheld costs an outside reader one note,
 * and a secret handed over cannot be taken back.
 */
export declare function mentionsCredential(text: unknown): boolean;
