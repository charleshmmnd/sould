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

import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LOCAL_AGENTS, KEY_SCOPE_MAX, cleanScope, PRIVACY_CLASSES, KEY_IMPORT_PER_DAY, KEY_IMPORT_MAX_CHARS, type KeyReads, type PrivacyClass } from "./access.js";

export interface OwnerStore {
  isAvailable(): boolean;
  queryFirst<T>(sql: string, bindings?: Record<string, unknown>): Promise<T[]>;
  queryExec(sql: string, bindings?: Record<string, unknown>): Promise<void>;
}

export class OwnerError extends Error {}

export const APPROVAL_KINDS = ["confirm_memory", "replace_belief", "privacy_apply", "desk_decision", "connect_app", "issue_key", "drop_obligation"] as const;
export type ApprovalKind = (typeof APPROVAL_KINDS)[number];
export type ApprovalStatus = "pending" | "granted" | "denied" | "used";

/** A request nobody answered, and a grant nobody used, both lapse after this long. */
export const APPROVAL_TTL_MS = 48 * 3600_000;
export const PASSPHRASE_MIN = 10;
export const MAX_BAD_TRIES = 5;
export const LOCK_MS = 15 * 60_000;
const PENDING_MAX = 50;
const ID_RE = /^owner_approval:[a-zA-Z0-9_]+$/;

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

// ── what an approval covers ─────────────────────────────────────────────────

const clean = (v: unknown, max: number): string => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, max) : "");

/**
 * The content of an action in one fixed form, so the request and the later use produce the same
 * digest or the approval does not fit. Whitespace is folded: an approval should not fail on a
 * line break, and should not pass on a changed word.
 */
export function actionContent(kind: ApprovalKind, args: Record<string, unknown>): Record<string, unknown> {
  switch (kind) {
    case "confirm_memory": {
      const text = clean(args.text, 8000);
      if (text.length < 5) throw new OwnerError(`confirm_memory needs "text": the memory Charles is confirming`);
      return { text };
    }
    case "replace_belief": {
      const old_text = clean(args.old_text, 8000), new_text = clean(args.new_text, 8000);
      if (old_text.length < 5 || new_text.length < 5) throw new OwnerError(`replace_belief needs "old_text" and "new_text"`);
      return { old_text, new_text };
    }
    case "privacy_apply": {
      const classes = [...new Set((Array.isArray(args.classes) ? args.classes : []).map((c) => clean(c, 40).toLowerCase()).filter(Boolean))].sort();
      if (classes.length === 0) throw new OwnerError(`privacy_apply needs "classes": the privacy classes to write`);
      return { classes };
    }
    case "desk_decision": {
      const id = clean(args.id, 80), resolution = clean(args.resolution, 6000);
      if (!/^desk_item:[a-zA-Z0-9_]+$/.test(id) || resolution.length < 5) throw new OwnerError(`desk_decision needs "id" (a desk item) and "resolution"`);
      return { id, resolution };
    }
    case "drop_obligation": {
      const id = clean(args.id, 80), reason = clean(args.reason, 4000), revision = Number(args.revision);
      if (!/^obligation:[a-zA-Z0-9_]+$/.test(id) || reason.length < 5 || !Number.isInteger(revision) || revision < 1) throw new OwnerError(`drop_obligation needs "id" (an obligation), "reason", and "revision" (the obligation's revision now, from reading it)`);
      return { id, reason, revision };
    }
    case "connect_app": {
      const app = clean(args.app, 200), agent = clean(args.agent, 80);
      if (!app || !agent) throw new OwnerError(`connect_app needs "app" and "agent"`);
      return { app, agent };
    }
    case "issue_key": {
      const name = clean(args.name, 40).toLowerCase(), agent = clean(args.agent, 64).toLowerCase();
      if (!/^[a-z0-9][a-z0-9-]{2,39}$/.test(name)) throw new OwnerError(`issue_key needs "name": 3 to 40 letters, digits or hyphens`);
      if (!/^[a-z0-9][a-z0-9._-]{1,63}$/.test(agent) || agent === "unknown" || LOCAL_AGENTS.has(agent)) throw new OwnerError(`issue_key needs "agent": the name the key writes under, and not a local agent's name`);
      const scope = cleanScope({ memories: args.memories, desk: args.desk })!;
      const asked = (Array.isArray(args.memories) ? args.memories.length : 0) + (Array.isArray(args.desk) ? args.desk.length : 0);
      if (args.standing !== undefined && args.standing !== true && args.standing !== false) throw new OwnerError(`issue_key: "standing" must be true or false`);
      const standing = args.standing === true;
      if (args.search !== undefined && args.search !== true && args.search !== false) throw new OwnerError(`issue_key: "search" must be true or false`);
      const search = args.search === true;
      // 1.0.10: what the key may search beyond the named ids, and what it may save. Each part is
      // asked for by name and checked strictly, so the page shows exactly what was requested.
      let reads: KeyReads | undefined;
      if (args.reads !== undefined) {
        const r = (args.reads && typeof args.reads === "object" && !Array.isArray(args.reads) ? args.reads : null) as Record<string, unknown> | null;
        if (!r) throw new OwnerError(`issue_key: "reads" must be an object: { classes: [...], unclassified, history, knowledge }`);
        const classes = Array.isArray(r.classes) ? r.classes : [];
        if (classes.some((c) => typeof c !== "string" || !(PRIVACY_CLASSES as readonly string[]).includes(c)) || new Set(classes).size !== classes.length) throw new OwnerError(`issue_key: "reads.classes" must be a list from ${PRIVACY_CLASSES.join(", ")}, with no repeats`);
        for (const f of ["unclassified", "history", "knowledge"]) if (r[f] !== undefined && r[f] !== true && r[f] !== false) throw new OwnerError(`issue_key: "reads.${f}" must be true or false`);
        if (Object.keys(r).some((k) => !["classes", "unclassified", "history", "knowledge"].includes(k))) throw new OwnerError(`issue_key: "reads" takes only classes, unclassified, history and knowledge`);
        const clean = cleanScope({ reads: r })!.reads;
        if (!clean) throw new OwnerError(`issue_key: "reads" opens nothing. Leave it out, or name what it opens`);
        reads = { classes: PRIVACY_CLASSES.filter((c) => clean.classes.includes(c)), ...(clean.unclassified ? { unclassified: true } : {}), ...(clean.history ? { history: true } : {}), ...(clean.knowledge ? { knowledge: true } : {}) };
      }
      // Where what the key reads ends up, in the owner's words for it ("ChatGPT, run by OpenAI").
      // Only shown; it changes nothing the key can do. Asked for with choices only.
      const service = typeof args.service === "string" ? args.service.replace(/[^\w .,()'-]/g, "").trim().slice(0, 80) : "";
      if (args.service !== undefined && (!service || !reads)) throw new OwnerError(`issue_key: "service" is a short plain name for where the agent runs, and goes with "reads"`);
      let writes: PrivacyClass[] | undefined;
      if (args.writes !== undefined) {
        const w = Array.isArray(args.writes) ? args.writes : null;
        if (!w || !w.length || w.some((c) => typeof c !== "string" || !(PRIVACY_CLASSES as readonly string[]).includes(c)) || new Set(w).size !== w.length) throw new OwnerError(`issue_key: "writes" must be a list from ${PRIVACY_CLASSES.join(", ")}, with no repeats`);
        const readable = reads?.classes ?? [];
        if (w.some((c) => !readable.includes(c as PrivacyClass))) throw new OwnerError(`issue_key: every class in "writes" must also be in "reads.classes": a key does not save what it may not read`);
        writes = PRIVACY_CLASSES.filter((c) => w.includes(c));
      }
      if (scope.memories.length + scope.desk.length === 0 && !standing && !search && !reads) throw new OwnerError(`issue_key needs "memories" and/or "desk" (the ids the key may read), or "standing": true, or "search": true, or "reads"`);
      if (scope.memories.length + scope.desk.length !== asked) throw new OwnerError(`issue_key: every id must look like memory:abc or desk_item:abc, with no repeats, at most ${KEY_SCOPE_MAX} of each`);
      // "standing" is part of what the owner reads and approves only when it is asked for.
      // The same holds for "search": a key approved without it has the content it always had.
      return { name, agent, memories: scope.memories, desk: scope.desk, ...(standing ? { standing: true } : {}), ...(search ? { search: true } : {}), ...(reads ? { reads } : {}), ...(writes ? { writes } : {}), ...(service ? { service } : {}) };
    }
    default:
      throw new OwnerError(`Unknown approval kind. Use one of ${APPROVAL_KINDS.join(", ")}.`);
  }
}

export function digestOf(kind: ApprovalKind, content: Record<string, unknown>): string {
  const keys = Object.keys(content).sort();
  return createHash("sha256").update(kind + "\n" + JSON.stringify(keys.map((k) => [k, content[k]]))).digest("hex");
}

/** What the owner reads before he decides. Built from the content itself. */
export function describe(kind: ApprovalKind, c: Record<string, unknown>): string {
  switch (kind) {
    case "confirm_memory": return `Mark this memory as confirmed by you:\n${c.text}`;
    case "replace_belief": return `Replace an old belief, even where another agent wrote it.\nOld: ${c.old_text}\nNew: ${c.new_text}`;
    case "privacy_apply": return `Write the suggested privacy class onto every unclassified memory in: ${(c.classes as string[]).join(", ")}. This decides what agents outside this machine may read.`;
    case "desk_decision": return `Close desk item ${c.id} as decided by you:\n${c.resolution}`;
    case "issue_key": { const base = `Issue an access key named "${c.name}" for the agent "${c.agent}".\nIt can read only these memories: ${(c.memories as string[]).join(", ") || "none"}\nIt can list, read and reply on only these desk items: ${(c.desk as string[]).join(", ") || "none"}\n${c.standing === true ? `It is a standing key. It can also list, read and reply on any desk item addressed to "${c.agent}", now or later, and read a memory attached to such an item while the item is open, the attachment has not been withdrawn, and the memory's privacy class is one "${c.agent}" may read.\nIt cannot post or close desk items, approve anything, deploy, spend, or save, change or replace any memory. Every call it makes is recorded.\n` : ""}${c.search === true ? `It is a searching key. It can search the memories whose privacy class your access policy lets "${c.agent}" read (general and business unless your policy file says otherwise), now and as more are classified. It cannot read a memory that has no privacy class, any conversation history, file, concept or reflection.\nIt cannot save, replace or see anything else. It works until you revoke it.` : `It cannot search, save, replace or see anything else. It works until you revoke it.`}`;
      if (!c.reads) return base;
      // A key with 1.0.10 choices is described from the top, one line per choice, so no older
      // sentence can contradict them. A key without them reads exactly as it always did.
      const who = `"${c.agent}"`;
      const r = c.reads as KeyReads;
      const w = (c.writes as string[] | undefined) ?? [];
      const yn = (b: unknown) => (b === true ? "YES" : "no");
      const any = (c.memories as string[]).length > 0;
      return [
        `Issue an access key named "${c.name}" for the agent ${who}.`,
        ``,
        `WHERE WHAT IT READS GOES`,
        c.service ? `${who} runs in ${c.service}. When ${who} searches or reads the desk, Sould sends what it returns there, off this computer.` : `${who} runs in an outside service. When ${who} searches or reads the desk, Sould sends what it returns there, off this computer.`,
        `The choices below can include private material${r.history === true ? " and complete conversation turns" : ""}.`,
        ``,
        `WHAT IT MAY SEARCH (these are the settings requested; each line is separate. To choose fewer, deny this and ask for a narrower one)`,
        ...PRIVACY_CLASSES.map((p) => `Memories classed ${p}: ${yn(r.classes.includes(p))}`),
        `Memories that have no privacy class (most of what was saved before December 2026, whatever they are about): ${yn(r.unclassified)}`,
        `Your conversation history with Claude Code, word for word: ${yn(r.history)}`,
        `Concepts, files, reflections, reasoning notes and skills: ${yn(r.knowledge)}`,
        `These choices replace the usual search policy for ${who} on this key. Narrowing that policy later will not narrow this key: revoke the key to narrow it.`,
        ``,
        `THE DESK`,
        c.standing === true ? `It can list, read and reply on any desk item addressed to ${who}, now or later, and read a memory attached to such an item, whatever the choices above say, because someone attached it on purpose.` : `It can list, read and reply on only these desk items: ${(c.desk as string[]).join(", ") || "none"}`,
        any ? `It can also read these memories by name, whatever the choices above say: ${(c.memories as string[]).join(", ")}` : `No memory is named on this key.`,
        ``,
        `THE CREDENTIAL FILTER`,
        `Sould tries to withhold any memory, turn or other record that mentions or contains a password, key, token or other credential, in searches, in named memories and in attached ones. It is a word and pattern filter: it may miss some and it blocks harmless records too. The text of desk items and replies is not filtered.`,
        ``,
        `WHAT IT MAY SAVE (separate from reading; reading does not give this)`,
        w.length
          ? `New memories classed: ${w.join(", ")}. One per call, at most ${KEY_IMPORT_PER_DAY} in any 24 hours, at most ${KEY_IMPORT_MAX_CHARS} characters each, and the credential filter applies. The size limit is only a size limit: it does not stop a pasted piece of conversation. Each item is stored under the name ${who}, marked as imported, never as verified or confirmed by you, and never replaces a record that is already here. Claude Code and anyone allowed to read its class can then find it. This gives nobody direct access to the history kept by the service ${who} runs in: only what ${who} chooses to save arrives.`
          : `Nothing.`,
        ``,
        `THE RECORD`,
        `Every call on this key is recorded on this computer: the time, the tool, and the ids of what was handed over. The search text itself is not kept in that record.`,
        ``,
        `It cannot change, replace or delete any memory, post or close desk items, approve anything, deploy or spend. It stays active until you revoke it.`,
      ].join("\n");
    }
    case "drop_obligation": return `Drop obligation ${c.id} as it stands at revision ${c.revision}: it will not be done and will stop being owed.\nReason given: ${c.reason}`;
    case "connect_app": return `Let the app "${c.app}" read and write the shared memory as the agent "${c.agent}".`;
  }
}

// ── the owner's passphrase ──────────────────────────────────────────────────

interface KeyFile { salt: string; hash: string; n: number; set_at: string }

/** The owner's passphrase, kept only as a salted scrypt hash in a file his account alone can read. */
export class OwnerKey {
  private bad = 0;
  private lockedUntil = 0;
  readonly file: string;
  constructor(dir: string, private now: () => number = Date.now) {
    this.file = join(dir, "owner-key.json");
  }
  private read(): KeyFile | null {
    try {
      const k = JSON.parse(readFileSync(this.file, "utf8")) as KeyFile;
      return k && typeof k.salt === "string" && typeof k.hash === "string" ? k : null;
    } catch { return null; }
  }
  isSet(): boolean { return existsSync(this.file) && this.read() !== null; }
  setAt(): string { return this.read()?.set_at ?? ""; }
  /** Short print of the stored hash, so the owner can see on his page if it was ever replaced. */
  fingerprint(): string { const k = this.read(); return k ? createHash("sha256").update(k.salt + k.hash).digest("hex").slice(0, 12) : ""; }
  private hash(pass: string, salt: Buffer, n: number): Buffer { return scryptSync(pass.normalize("NFKC"), salt, 32, { N: n, r: 8, p: 1, maxmem: 256 * n * 8 }); }

  /** Set it the first time, or change it with the current one. */
  set(next: string, current = ""): void {
    if (typeof next !== "string" || next.trim().length < PASSPHRASE_MIN) throw new OwnerError(`The passphrase needs at least ${PASSPHRASE_MIN} characters.`);
    if (this.isSet() && !this.check(current)) throw new OwnerError("A passphrase is already set. Changing it needs the current one.");
    const salt = randomBytes(16), n = 32768;
    const body: KeyFile = { salt: salt.toString("hex"), hash: this.hash(next, salt, n).toString("hex"), n, set_at: new Date(this.now()).toISOString() };
    mkdirSync(join(this.file, ".."), { recursive: true });
    const tmp = this.file + ".new";
    writeFileSync(tmp, JSON.stringify(body), { mode: 0o600 });
    try { chmodSync(tmp, 0o600); } catch { /* a file system without modes */ }
    renameSync(tmp, this.file);
  }

  lockedFor(): number { return Math.max(0, this.lockedUntil - this.now()); }

  /** True only for the right passphrase. Five wrong tries lock checking for fifteen minutes. */
  check(pass: string): boolean {
    const k = this.read();
    if (!k || typeof pass !== "string" || !pass) return false;
    if (this.now() < this.lockedUntil) return false;
    const want = Buffer.from(k.hash, "hex"), got = this.hash(pass, Buffer.from(k.salt, "hex"), k.n || 32768);
    const ok = want.length === got.length && timingSafeEqual(want, got);
    if (ok) { this.bad = 0; return true; }
    if (++this.bad >= MAX_BAD_TRIES) { this.lockedUntil = this.now() + LOCK_MS; this.bad = 0; }
    return false;
  }
}

// ── asking, deciding, using ─────────────────────────────────────────────────

function needId(raw: unknown): string {
  const id = typeof raw === "string" ? raw.trim() : "";
  if (!ID_RE.test(id)) throw new OwnerError(`"approval_id" must look like owner_approval:abc123`);
  return id;
}

async function load(store: OwnerStore, id: string): Promise<Approval> {
  const rows = await store.queryFirst<Approval>(`SELECT * FROM ${id}`);
  if (!rows[0]) throw new OwnerError(`${id} does not exist`);
  return { ...rows[0], id: String(rows[0].id) };
}

/** An agent asks. Nothing is approved by asking. */
export async function approvalRequest(store: OwnerStore, agent: string, args: Record<string, unknown>, now = Date.now()): Promise<Approval> {
  if (!agent || agent === "unknown") throw new OwnerError("An approval request needs to know which agent is asking.");
  const kind = String(args.kind ?? "") as ApprovalKind;
  if (!APPROVAL_KINDS.includes(kind)) throw new OwnerError(`"kind" must be one of ${APPROVAL_KINDS.join(", ")}`);
  const content = actionContent(kind, args);
  const open = await store.queryFirst<{ id: string }>(`SELECT id FROM owner_approval WHERE status = 'pending' LIMIT ${PENDING_MAX + 1}`);
  if (open.length > PENDING_MAX) throw new OwnerError(`${PENDING_MAX} requests are already waiting for Charles. Ask him to answer those first.`);
  const record = {
    kind, digest: digestOf(kind, content), content, shown: describe(kind, content),
    note: clean(args.note, 600) || undefined, requested_by: agent, status: "pending" as const, expires_at: now + APPROVAL_TTL_MS,
  };
  const rows = await store.queryFirst<Approval>(`CREATE owner_approval CONTENT $record`, { record });
  if (!rows[0]) throw new OwnerError("The request could not be saved.");
  return { ...rows[0], id: String(rows[0].id) };
}

export async function approvalRead(store: OwnerStore, idRaw: unknown): Promise<Approval> {
  return load(store, needId(idRaw));
}

export async function approvalList(store: OwnerStore, status: ApprovalStatus | "all" = "pending"): Promise<Approval[]> {
  const rows = status === "all"
    ? await store.queryFirst<Approval>(`SELECT * FROM owner_approval ORDER BY created_at DESC LIMIT 100`)
    : await store.queryFirst<Approval>(`SELECT * FROM owner_approval WHERE status = $status ORDER BY created_at DESC LIMIT 100`, { status });
  return rows.map((r) => ({ ...r, id: String(r.id) }));
}

/** The owner answers. The passphrase is checked here, in the process that keeps the records. */
export async function approvalDecide(store: OwnerStore, key: OwnerKey, args: { id: unknown; decision: unknown; passphrase: unknown }, now = Date.now()): Promise<Approval> {
  const id = needId(args.id);
  const decision = args.decision === "approve" ? "granted" : args.decision === "deny" ? "denied" : "";
  if (!decision) throw new OwnerError(`"decision" must be approve or deny`);
  if (!key.isSet()) throw new OwnerError("No owner passphrase is set yet. Charles sets it on the owner page.");
  if (key.lockedFor() > 0) throw new OwnerError("Too many wrong passphrases. Approvals are locked for a few minutes.");
  if (!key.check(String(args.passphrase ?? ""))) throw new OwnerError("That is not the owner's passphrase.");
  const item = await load(store, id);
  if (item.status !== "pending") throw new OwnerError(`${id} was already ${item.status}`);
  if (now > item.expires_at) throw new OwnerError(`${id} has expired. The agent has to ask again.`);
  const rows = await store.queryFirst<Approval>(
    `UPDATE ${id} SET status = $decision, decided_at = time::now(), expires_at = $exp WHERE status = 'pending' RETURN AFTER`,
    { decision, exp: now + APPROVAL_TTL_MS });
  if (!rows[0]) throw new OwnerError(`${id} was answered a moment ago`);
  return { ...rows[0], id: String(rows[0].id) };
}

/**
 * A tool is about to do something that needs Charles. It hands over the approval id and what it
 * is about to do. The approval is spent only if it was granted for exactly that, and only once.
 */
export async function approvalUse(store: OwnerStore, agent: string, idRaw: unknown, kind: ApprovalKind, args: Record<string, unknown>, now = Date.now()): Promise<Approval> {
  const id = needId(idRaw);
  const item = await load(store, id);
  if (item.kind !== kind) throw new OwnerError(`${id} approves a ${item.kind}, not a ${kind}`);
  if (item.status === "pending") throw new OwnerError(`${id} is still waiting for Charles`);
  if (item.status === "denied") throw new OwnerError(`Charles denied ${id}`);
  if (item.status === "used") throw new OwnerError(`${id} was already used. One approval covers one action.`);
  if (now > item.expires_at) throw new OwnerError(`${id} has expired. Ask again.`);
  if (item.digest !== digestOf(kind, actionContent(kind, args))) {
    throw new OwnerError(`${id} was granted for different content. Charles approved:\n${item.shown}`);
  }
  // The one-use seal: a record with a fixed id can be created once, and the database refuses the
  // second CREATE. Measured with scripts/owner-probe.mjs, two agents on two connections racing
  // for one approval: on the surrealkv engine the memory runs on, one winner every time. On
  // SurrealDB's in-memory engine (3.1.4) both won about 1 time in 100, for this CREATE and for a
  // conditional UPDATE alike, so the single use is only as good as the engine: never run Sould's
  // approvals on `surreal start memory`, and rerun the probe after any database upgrade.
  const useId = `owner_use:\`${id.split(":")[1]}\``;
  try {
    const seal = await store.queryFirst<{ id: unknown }>(`CREATE ${useId} CONTENT $record`, { record: { approval: id, used_by: agent, kind } });
    if (!seal[0]) throw new OwnerError(`${id} was already used. One approval covers one action.`);
  } catch (e) {
    if (e instanceof OwnerError) throw e;
    if (/already exists/i.test(String((e as Error)?.message))) throw new OwnerError(`${id} was already used. One approval covers one action.`);
    throw e;
  }
  const rows = await store.queryFirst<Approval>(
    `UPDATE ${id} SET status = 'used', used_by = $agent, used_at = time::now() WHERE status = 'granted' RETURN AFTER`, { agent });
  return { ...(rows[0] ?? item), id, status: "used", used_by: agent };
}

/**
 * Spend a granted approval for exactly the content kept on it, and hand that content back.
 * For actions done outside the tools (the gateway issuing an access key): the caller cannot
 * bring its own version of what was approved.
 */
export async function approvalRedeem(store: OwnerStore, agent: string, idRaw: unknown, kind: ApprovalKind, now = Date.now()): Promise<{ approval: Approval; content: Record<string, unknown> }> {
  const item = await load(store, needId(idRaw));
  if (!item.content || typeof item.content !== "object") throw new OwnerError(`${item.id} carries no content to redeem`);
  const approval = await approvalUse(store, agent, item.id, kind, item.content, now);
  return { approval, content: actionContent(kind, item.content) };
}

export function approvalLine(a: Approval): string {
  return `${a.id}  [${a.kind}, ${a.status}]  asked by ${a.requested_by}`;
}
