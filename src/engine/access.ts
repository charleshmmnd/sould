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

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const PRIVACY_CLASSES = ["general", "business", "personal", "family", "legal", "financial"] as const;
export type PrivacyClass = (typeof PRIVACY_CLASSES)[number];

/** Agents that run on the owner's machine with the owner's own file access. */
export const LOCAL_AGENTS: ReadonlySet<string> = new Set(["claude-code", "codex"]);
const REMOTE_DEFAULT: readonly PrivacyClass[] = ["general", "business"];

/** The tools an agent without full access may call. Each one applies the access check itself. */
export const RESTRICTED_AGENT_TOOLS: ReadonlySet<string> = new Set(["recall", "record_finding", "import_memories", "supersede", "desk", "owner_approval"]);

export interface AgentAccess {
  /** True: no filtering at all (the pre-1.0 behaviour). */
  all: boolean;
  classes: ReadonlySet<string>;
  /** May this agent read a record that has no privacy class yet? */
  unclassified: boolean;
}

export interface AccessPolicyFile {
  agents?: Record<string, { classes?: string[]; unclassified?: boolean }>;
}

export function cleanPrivacy(v: unknown): PrivacyClass | "" {
  const s = typeof v === "string" ? v.trim().toLowerCase() : "";
  return (PRIVACY_CLASSES as readonly string[]).includes(s) ? (s as PrivacyClass) : "";
}

let cache: { at: number; policy: AccessPolicyFile } | null = null;

/** @internal test hook */
export function _resetAccessCache(): void { cache = null; }

export function loadPolicy(now: number = Date.now()): AccessPolicyFile {
  if (cache && now - cache.at < 30_000) return cache.policy;
  let policy: AccessPolicyFile = {};
  try {
    const file = process.env.SOULD_ACCESS_FILE ?? join(homedir(), ".sould", "access.json");
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    if (parsed && typeof parsed === "object") policy = parsed as AccessPolicyFile;
  } catch { /* no file, or unreadable: the defaults apply */ }
  cache = { at: now, policy };
  return policy;
}

export function accessFor(agent: string, policy: AccessPolicyFile = loadPolicy()): AgentAccess {
  const rule = policy.agents?.[agent];
  if (rule && Array.isArray(rule.classes)) {
    if (rule.classes.includes("*")) return { all: true, classes: new Set(PRIVACY_CLASSES), unclassified: true };
    return {
      all: false,
      classes: new Set(rule.classes.map((c) => cleanPrivacy(c)).filter(Boolean)),
      unclassified: rule.unclassified === true,
    };
  }
  // No rule. An agent with no name is a pre-1.0 Claude Code relay: local, as it always was.
  if (!agent || LOCAL_AGENTS.has(agent)) return { all: true, classes: new Set(PRIVACY_CLASSES), unclassified: true };
  return { all: false, classes: new Set(REMOTE_DEFAULT), unclassified: false };
}

/**
 * What a searching key may read for its agent. The owner's policy for that agent, but never
 * "everything": a key is an outside reader, so a policy of "*" or a local agent's name falls back
 * to the remote default, and a record with no privacy class is never handed to a key.
 */
export function keySearchAccess(agent: string, policy: AccessPolicyFile = loadPolicy()): AgentAccess {
  const a = accessFor(agent, policy);
  if (a.all) return { all: false, classes: new Set(REMOTE_DEFAULT), unclassified: false };
  return { all: false, classes: a.classes, unclassified: false };
}

/** May an agent with this access read a record of this privacy class ("" = not classified)? */
export function mayRead(access: AgentAccess, privacy: string | undefined | null): boolean {
  if (access.all) return true;
  const p = cleanPrivacy(privacy);
  if (!p) return access.unclassified;
  return access.classes.has(p);
}

/**
 * 1.0 access keys: a key the owner issued for one narrow job reads only the memories and desk
 * items named on it, whatever privacy class they carry, and nothing else at all.
 */
export interface KeyReads { classes: PrivacyClass[]; unclassified?: boolean; history?: boolean; knowledge?: boolean }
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
export const KEY_SCOPE_MAX = 20;
// A sealed note (src/engine/sealed.ts) is named on a key and attached to a desk item the same way a memory is.
const MEMORY_ID = /^(memory|sealed_note):[A-Za-z0-9_]+$/;
const DESK_ID = /^desk_item:[A-Za-z0-9_]+$/;

function idList(raw: unknown, re: RegExp): string[] {
  const out = (Array.isArray(raw) ? raw : []).map((v) => (typeof v === "string" ? v.trim() : "")).filter((v) => re.test(v));
  return [...new Set(out)].sort().slice(0, KEY_SCOPE_MAX);
}

/**
 * Reads a scope off a call. Anything that is present but not a well-formed scope becomes the
 * empty scope (reads nothing), never "no scope": a damaged limit must not turn into no limit.
 */
export function cleanScope(raw: unknown): KeyScope | undefined {
  if (raw === undefined) return undefined;
  const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const scope: KeyScope = { memories: idList(o.memories, MEMORY_ID), desk: idList(o.desk, DESK_ID) };
  // Only the exact value true widens a key. Anything else leaves it at the named ids.
  if (o.standing === true) scope.standing = true;
  if (o.search === true) scope.search = true;
  const classList = (v: unknown): PrivacyClass[] =>
    Array.isArray(v) ? [...new Set(v.filter((c): c is PrivacyClass => typeof c === "string" && (PRIVACY_CLASSES as readonly string[]).includes(c)))] : [];
  if (o.reads && typeof o.reads === "object" && !Array.isArray(o.reads)) {
    const r = o.reads as Record<string, unknown>;
    const reads: KeyReads = { classes: classList(r.classes) };
    if (r.unclassified === true) reads.unclassified = true;
    if (r.history === true) reads.history = true;
    if (r.knowledge === true) reads.knowledge = true;
    if (reads.classes.length || reads.unclassified || reads.history || reads.knowledge) scope.reads = reads;
  }
  // A key never saves into a class it cannot read back under its own scope.
  const writes = classList(o.writes).filter((c) => scope.reads?.classes.includes(c));
  if (writes.length) scope.writes = writes;
  if (typeof o.key === "string" && /^[a-z0-9][a-z0-9-]{2,39}$/.test(o.key)) scope.key = o.key;
  return scope;
}

/** The tools a scoped key may call. */
export const SCOPED_KEY_TOOLS: ReadonlySet<string> = new Set(["recall", "desk"]);
const CONTRIBUTING_KEY_TOOLS: ReadonlySet<string> = new Set(["recall", "desk", "import_memories"]);
/** The tools this key may call: the two every key has, plus import_memories on a key that may save. */
export function keyTools(scope: KeyScope | undefined): ReadonlySet<string> {
  return scope?.writes?.length ? CONTRIBUTING_KEY_TOOLS : SCOPED_KEY_TOOLS;
}

/** What a key's search may read: the owner's choices on the key when it has them, else the searching-key rule. */
export function keyReadAccess(scope: KeyScope, agent: string): AgentAccess {
  if (!scope.reads) return keySearchAccess(agent);
  return { all: false, classes: new Set(scope.reads.classes), unclassified: scope.reads.unclassified === true };
}

/** Limits on what a key that may save can save (1.0.10). */
export const KEY_IMPORT_PER_DAY = 20;
export const KEY_IMPORT_MAX_CHARS = 2000;

const CREDENTIAL_WORDS = /\b(pass ?words?|passwd|passphrases?|api[ _-]?keys?|secret\w*|tokens?|credential\w*|creds|ssh[ _-]key\w*|private[ _-]key\w*|access[ _-]key\w*|signing[ _-]key\w*|bearer|login (is|details|info)|log ?in:|2fa|one[- ]time code|ftp[ _-]?pass\w*|cpanel)\b|\.pem\b|\.env\b|\.bearer\b|\.token\b/i;
const CREDENTIAL_SHAPES = /(?:sk|rk|pk)[_-](?:live|test|proj|ant|or)[_-][A-Za-z0-9_-]{6,}|\bsk-[A-Za-z0-9_-]{16,}|whsec_[A-Za-z0-9]{6,}|gsk_[A-Za-z0-9]{6,}|gh[pousr]_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{10,}|xox[abprs]-[A-Za-z0-9-]{8,}|\bAKIA[0-9A-Z]{12,}|-----BEGIN [A-Z ]+-----|sould_key_[A-Za-z0-9_-]+|\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6,}|\b[A-Z][A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASS|PASSWORD|PWD)\b\s*[=:]|:\/\/[^\s\/:@]+:[^\s\/@]+@|[A-Za-z0-9+\/_-]{40,}/;
/**
 * True when a record mentions a credential or contains something shaped like one. Such a record
 * is never handed to an access key, whatever the key's flags and whatever class the record has.
 * It leans far toward yes on purpose: a work note withheld costs an outside reader one note,
 * and a secret handed over cannot be taken back.
 */
export function mentionsCredential(text: unknown): boolean {
  const t = typeof text === "string" ? text : text == null ? "" : JSON.stringify(text) ?? "";
  return CREDENTIAL_WORDS.test(t) || CREDENTIAL_SHAPES.test(t);
}
