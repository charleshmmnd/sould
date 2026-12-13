/**
 * The shared desk (Sould 1.0).
 *
 * Two models work on one memory. The desk is where either of them leaves work for the other:
 * a task to pick up, a claim to check independently, a question. It is deliberately small.
 *
 * Rules the desk enforces, because a rule kept only by good intentions is not kept:
 *   - Every item and every reply carries its author (the host the relay serves).
 *   - A review cannot be agreed by the agent that asked for it. Agreement has to come from
 *     the other side, and it has to say what it checked.
 *   - A review that is disputed three times stops and waits for Charles. Two models that
 *     cannot settle something in three rounds will not settle it in thirty.
 *   - An item that waits for Charles is closed only with an approval he granted himself
 *     (src/engine/owner.ts). His words typed in by an agent are a note, not a decision.
 *   - A task has one owner at a time, and says who.
 *   - A memory is shared with the other side only by attaching it to an item addressed to
 *     that side. The sender can attach only what it may read itself, and only what the
 *     recipient's privacy rules allow. Withdrawing the attachment, closing the item, changing
 *     the memory's class or forgetting the memory each end the sharing at once, because the
 *     check is made again on every read.
 *
 * Nothing here sends, publishes, deploys or spends. The desk only records.
 */

import { randomBytes } from "node:crypto";
import { UNATTENDED_MARK } from "../shared/unattended.js";
import { accessFor, mayRead } from "./access.js";

export interface DeskStore {
  isAvailable(): boolean;
  queryFirst<T>(sql: string, bindings?: Record<string, unknown>): Promise<T[]>;
  queryExec(sql: string, bindings?: Record<string, unknown>): Promise<void>;
}

export const DESK_KINDS = ["task", "review", "question", "note"] as const;
export type DeskKind = (typeof DESK_KINDS)[number];
export const DESK_VERDICTS = ["agree", "disagree", "changes", "info"] as const;
export type DeskVerdict = (typeof DESK_VERDICTS)[number];
export type DeskStatus = "open" | "claimed" | "agreed" | "needs_charles" | "closed";

/** Disputed rounds allowed on a review before it stops and waits for Charles. */
export const DESK_MAX_ROUNDS = 3;

const TITLE_MAX = 200;
const BODY_MAX = 6000;
const EVIDENCE_MAX = 2000;
const LIST_MAX = 30;
const ID_RE = /^desk_item:[a-zA-Z0-9_]+$/;
const MEMORY_RE = /^(memory|sealed_note):[a-zA-Z0-9_]+$/;
/** Memories one desk item may carry. */
export const ATTACH_MAX = 10;
/** Memories a standing key is handed in one recall. */
export const SHARED_MAX = 40;

export interface DeskReply {
  author: string;
  author_model?: string;
  verdict: DeskVerdict;
  body: string;
  evidence?: string;
  at: string;
  /** Set by the daemon only, on a reply written by an unattended session (see gateway/wake.ts). Never taken from a caller's text. */
  unattended?: boolean;
  /** The request number the unattended reply answers: 0 for the item itself, otherwise a reply number. */
  request?: number;
  /** The unattended session said an attended one is needed. The request stays on the waiting list. */
  needs_attended?: boolean;
  /** A random id the daemon gives an unattended reply, so the writer can tell its own reply from another's written in the same instant. */
  reply_id?: string;
}

export interface DeskItem {
  id: string;
  kind: DeskKind;
  title: string;
  body: string;
  author: string;
  author_model?: string;
  to?: string;
  owner?: string;
  status: DeskStatus;
  rounds: number;
  evidence?: string;
  project?: string;
  replies: DeskReply[];
  resolution?: string;
  charles_said?: string;
  /** Memory ids the author shared with the agent this item is addressed to. */
  attached?: string[];
  created_at?: unknown;
  updated_at?: unknown;
}

export interface DeskActor { agent: string; model?: string }

export class DeskError extends Error {}

function text(v: unknown, max: number): string {
  return typeof v === "string" ? v.trim().slice(0, max) : "";
}

/** Words somebody wrote are never cut short without saying so: over the limit is refused, with both numbers,
 *  so the writer sends it in parts. (2026-12-13: a 12,051 character manuscript was cut to 6,000 and reported as posted.) */
function whole(v: unknown, max: number, field: string): string {
  const t = typeof v === "string" ? v.trim() : "";
  if (t.length > max) throw new DeskError(`"${field}" is ${t.length} characters and the desk keeps at most ${max}. Nothing was saved. Send it in parts of at most ${max} characters each.`);
  return t;
}

function needId(v: unknown): string {
  const id = text(v, 80);
  if (!ID_RE.test(id)) throw new DeskError(`"id" must be a desk item id such as desk_item:abc123 (got "${id.slice(0, 40)}")`);
  return id;
}

function needActor(actor: DeskActor): string {
  // An unsigned note on a shared desk is worth nothing: nobody can weigh it.
  if (!actor.agent || actor.agent === "unknown") {
    throw new DeskError("the desk needs to know who is writing. Start the Sould tool client with SOULD_AGENT set (for example SOULD_AGENT=codex).");
  }
  return actor.agent;
}

function normalize(row: Record<string, unknown>): DeskItem {
  return {
    ...(row as unknown as DeskItem),
    id: String(row.id ?? ""),
    rounds: Number(row.rounds ?? 0),
    replies: Array.isArray(row.replies) ? (row.replies as DeskReply[]) : [],
    attached: Array.isArray(row.attached) ? (row.attached as unknown[]).filter((v): v is string => typeof v === "string" && MEMORY_RE.test(v)) : [],
  };
}

interface MemoryRow { id: unknown; text?: string; active?: boolean; privacy?: string; author?: string }

async function memoryRow(store: DeskStore, id: string): Promise<MemoryRow | undefined> {
  if (!MEMORY_RE.test(id)) return undefined;
  const rows = await store.queryFirst<MemoryRow>(`SELECT id, text, active, privacy, author FROM ${id}`);
  const r = rows[0];
  return r && r.active !== false && typeof r.text === "string" ? r : undefined;
}

/** May this sender hand this memory to this recipient? Says why not, or "" when it may. */
function whyNotShare(row: MemoryRow | undefined, id: string, sender: string, to: string): string {
  if (!row) return `${id} does not exist or has been forgotten`;
  // The sender cannot pass on what it could not read itself (its own writing excepted).
  if (row.author !== sender && !mayRead(accessFor(sender), row.privacy)) return `${id} is not ${sender}'s to share`;
  // The recipient's privacy rules stand. An attachment is not a way around them.
  if (!mayRead(accessFor(to), row.privacy)) return `${id} is classed "${row.privacy || "not classified"}", which ${to} may not read. Classify it first (privacy tool) if it should be shared`;
  return "";
}

function attachList(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  const list = Array.isArray(raw) ? raw : [raw];
  const ids = list.map((v) => (typeof v === "string" ? v.trim() : ""));
  if (ids.some((v) => !MEMORY_RE.test(v))) throw new DeskError(`"attach" takes memory ids such as memory:abc123`);
  return [...new Set(ids)];
}

async function checkShare(store: DeskStore, ids: string[], sender: string, to: string | undefined): Promise<void> {
  if (ids.length === 0) return;
  if (!to) throw new DeskError(`a memory can be attached only to an item addressed to one agent ("to")`);
  for (const id of ids) {
    const why = whyNotShare(await memoryRow(store, id), id, sender, to);
    if (why) throw new DeskError(`not attached: ${why}`);
  }
}

/** Attach memories to an item, or take them back. Only the item's author can. */
export async function deskAttach(store: DeskStore, actor: DeskActor, args: Record<string, unknown>, withdraw = false): Promise<DeskItem> {
  const me = needActor(actor);
  const item = await load(store, needId(args.id));
  if (item.author !== me) throw new DeskError(`only ${item.author}, who wrote ${item.id}, can ${withdraw ? "withdraw" : "attach"} memories on it`);
  const ids = attachList(args.attach ?? args.memory);
  if (ids.length === 0) throw new DeskError(`say which memory: "attach": ["memory:abc123"]`);
  const now = item.attached ?? [];
  let next: string[];
  if (withdraw) next = now.filter((m) => !ids.includes(m));
  else {
    if (item.status === "closed") throw new DeskError(`${item.id} is closed`);
    await checkShare(store, ids, me, item.to);
    next = [...new Set([...now, ...ids])];
    if (next.length > ATTACH_MAX) throw new DeskError(`an item carries at most ${ATTACH_MAX} memories`);
  }
  const rows = await store.queryFirst<Record<string, unknown>>(
    `UPDATE ${item.id} SET attached = $next, updated_at = time::now() RETURN AFTER`, { next });
  if (!rows[0]) throw new DeskError("the desk item was not updated");
  return normalize(rows[0]);
}

export interface DeskFeedItem { id: string; kind: string; title: string; author: string; status: string; replies: number; lastReplyAuthor: string }

/**
 * What the gateway needs to tell an agent that work is waiting: the open items addressed to
 * it, with who wrote them and who replied last. No bodies, no replies' text, no attachments.
 */
export async function deskFeed(store: DeskStore, agent: string): Promise<DeskFeedItem[]> {
  if (!agent || agent === "unknown") return [];
  const rows = await store.queryFirst<Record<string, unknown>>(
    `SELECT * FROM desk_item WHERE to = $agent AND status != 'closed' ORDER BY updated_at DESC LIMIT ${LIST_MAX}`, { agent });
  return rows.map(normalize).filter((i) => i.to === agent && i.status !== "closed").map((i) => ({
    id: i.id, kind: i.kind, title: i.title, author: i.author, status: i.status,
    replies: i.replies.length, lastReplyAuthor: i.replies.length ? String(i.replies[i.replies.length - 1]!.author ?? "") : "",
  }));
}

/** One open desk item as the waker sees it: who wrote each reply, and which replies an unattended session wrote. No text. */
export interface LocalFeedItem extends DeskFeedItem { to: string; replyAuthors: string[]; unattendedReplies: number[]; deferred: Array<{ reply: number; request: number }> }

/**
 * The desk as the waker needs it for an agent on this computer: every open item the agent
 * wrote or that is addressed to it. Ids, titles and who wrote each reply; no bodies. An
 * access key never gets this (its feed is deskFeed, addressed items only).
 */
export async function deskFeedLocal(store: DeskStore, agent: string): Promise<LocalFeedItem[]> {
  if (!agent || agent === "unknown") return [];
  const rows = await store.queryFirst<Record<string, unknown>>(
    `SELECT * FROM desk_item WHERE (to = $agent OR author = $agent) AND status != 'closed' ORDER BY updated_at DESC LIMIT ${LIST_MAX}`, { agent });
  return rows.map(normalize).filter((i) => (i.to === agent || i.author === agent) && i.status !== "closed").map((i) => ({
    id: i.id, kind: i.kind, title: i.title, author: i.author, to: i.to ?? "", status: i.status,
    replies: i.replies.length, lastReplyAuthor: i.replies.length ? String(i.replies[i.replies.length - 1]!.author ?? "") : "",
    replyAuthors: i.replies.map((r) => String(r.author ?? "")),
    // From what the daemon stored, never from the reply's text: a first line anyone can type proves nothing.
    unattendedReplies: i.replies.map((r, n) => (r.unattended === true ? n + 1 : 0)).filter(Boolean),
    deferred: i.replies.map((r, n) => ({ reply: n + 1, request: Number(r.request ?? -1), yes: r.unattended === true && r.needs_attended === true }))
      .filter((d) => d.yes && Number.isInteger(d.request) && d.request >= 0).map(({ reply, request }) => ({ reply, request })),
  }));
}

export interface SharedMemory { id: string; text: string; item: string }

/**
 * What a standing key may read for its agent right now: memories attached to items addressed
 * to that agent that are not closed. Every condition is checked again on each call, so a
 * withdrawn attachment, a closed item, a forgotten memory or a changed privacy class each
 * stop the sharing with the very next read.
 */
export async function deskShared(store: DeskStore, agent: string): Promise<SharedMemory[]> {
  if (!agent || agent === "unknown") return [];
  const rows = await store.queryFirst<Record<string, unknown>>(
    `SELECT * FROM desk_item WHERE to = $agent AND status != 'closed' ORDER BY updated_at DESC LIMIT ${LIST_MAX}`, { agent });
  const out: SharedMemory[] = [];
  const seen = new Set<string>();
  for (const item of rows.map(normalize)) {
    if (item.to !== agent || item.status === "closed") continue;
    for (const id of item.attached ?? []) {
      if (seen.has(id) || out.length >= SHARED_MAX) continue;
      const row = await memoryRow(store, id);
      if (whyNotShare(row, id, item.author, agent)) continue;
      seen.add(id);
      out.push({ id, text: row!.text!, item: item.id });
    }
  }
  return out;
}

async function load(store: DeskStore, id: string): Promise<DeskItem> {
  const rows = await store.queryFirst<Record<string, unknown>>(`SELECT * FROM ${id}`);
  if (!rows[0]) throw new DeskError(`no desk item ${id}`);
  return normalize(rows[0]);
}

export async function deskPost(store: DeskStore, actor: DeskActor, args: Record<string, unknown>): Promise<DeskItem> {
  const author = needActor(actor);
  const kind = text(args.kind, 20) as DeskKind;
  if (!DESK_KINDS.includes(kind)) throw new DeskError(`"kind" must be one of: ${DESK_KINDS.join(", ")}`);
  const title = whole(args.title, TITLE_MAX, "title");
  const body = whole(args.body, BODY_MAX, "body");
  if (title.length < 4) throw new DeskError(`"title" is required (a short line saying what this is)`);
  if (kind !== "note" && body.length < 10) throw new DeskError(`"body" is required: say what is asked and what is already known`);
  const record: Record<string, unknown> = { kind, title, body, author, status: "open", rounds: 0, replies: [] };
  if (actor.model) record.author_model = actor.model;
  const to = text(args.to, 64).toLowerCase();
  if (to) record.to = to;
  const evidence = whole(args.evidence, EVIDENCE_MAX, "evidence");
  if (evidence) record.evidence = evidence;
  const project = text(args.project, 80);
  if (project) record.project = project;
  const attach = attachList(args.attach);
  if (attach.length > ATTACH_MAX) throw new DeskError(`an item carries at most ${ATTACH_MAX} memories`);
  await checkShare(store, attach, author, to || undefined);
  if (attach.length) record.attached = attach;
  const rows = await store.queryFirst<Record<string, unknown>>(
    `CREATE desk_item CONTENT $record RETURN AFTER`, { record });
  if (!rows[0]) throw new DeskError("the desk item was not saved");
  return normalize(rows[0]);
}

export async function deskList(store: DeskStore, actor: DeskActor, args: Record<string, unknown>): Promise<DeskItem[]> {
  const status = text(args.status, 20);
  const where: string[] = [];
  const bind: Record<string, unknown> = {};
  if (status === "all") { /* everything */ }
  else if (status) { where.push("status = $status"); bind.status = status; }
  else where.push("status != 'closed'");
  if (args.mine === true) {
    // What is waiting on me: addressed to me or to anyone, not written by me, or owned by me.
    where.push("((author != $me AND (to IS NONE OR to = $me)) OR owner = $me)");
    bind.me = needActor(actor);
  }
  if (typeof args.addressed_to === "string" && args.addressed_to) {
    // A standing access key: only items addressed to its agent by name.
    where.push("to = $addressed");
    bind.addressed = args.addressed_to;
  }
  if (typeof args.restricted_to === "string" && args.restricted_to) {
    // An agent without full access: only items left for it by name, or written by it.
    where.push("(to = $only OR author = $only)");
    bind.only = args.restricted_to;
  }
  const rows = await store.queryFirst<Record<string, unknown>>(
    `SELECT * FROM desk_item ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY updated_at DESC LIMIT ${LIST_MAX}`, bind);
  return rows.map(normalize);
}

export async function deskRead(store: DeskStore, args: Record<string, unknown>): Promise<DeskItem> {
  return load(store, needId(args.id));
}

export async function deskClaim(store: DeskStore, actor: DeskActor, args: Record<string, unknown>): Promise<DeskItem> {
  const me = needActor(actor);
  const id = needId(args.id);
  const item = await load(store, id);
  if (item.status === "closed") throw new DeskError(`${id} is closed`);
  if (item.status === "needs_charles") throw new DeskError(`${id} is waiting for Charles; it cannot be claimed`);
  if (item.owner && item.owner !== me) throw new DeskError(`${id} is already owned by ${item.owner}`);
  if (item.to && item.to !== me) throw new DeskError(`${id} was left for ${item.to}`);
  // The WHERE makes the claim safe when both agents reach for the same item at once.
  await store.queryExec(
    `UPDATE ${id} SET owner = $me, status = 'claimed', updated_at = time::now() WHERE owner IS NONE OR owner = $me`, { me });
  const after = await load(store, id);
  if (after.owner !== me) throw new DeskError(`${id} was claimed by ${after.owner ?? "someone else"} first`);
  return after;
}

export async function deskReply(store: DeskStore, actor: DeskActor, args: Record<string, unknown>): Promise<DeskItem> {
  const me = needActor(actor);
  const id = needId(args.id);
  const verdict = (text(args.verdict, 20) || "info") as DeskVerdict;
  if (!DESK_VERDICTS.includes(verdict)) throw new DeskError(`"verdict" must be one of: ${DESK_VERDICTS.join(", ")}`);
  const body = whole(args.body, BODY_MAX, "body");
  if (body.length < 3) throw new DeskError(`"body" is required`);
  const evidence = whole(args.evidence, EVIDENCE_MAX, "evidence");
  const item = await load(store, id);
  if (item.status === "closed") throw new DeskError(`${id} is closed`);
  if (item.status === "needs_charles") {
    throw new DeskError(`${id} went ${DESK_MAX_ROUNDS} rounds without agreement and is waiting for Charles. Show it to him; do not argue it further here.`);
  }

  const judging = verdict !== "info";
  if (judging && item.kind === "review") {
    if (verdict === "agree" && item.author === me) {
      throw new DeskError("a review cannot be agreed by the agent that asked for it. The other agent has to check it.");
    }
    if (verdict === "agree" && !evidence) {
      throw new DeskError(`agreeing needs "evidence": what you checked yourself and what it showed. Agreement without a check is an echo.`);
    }
  }

  const reply: DeskReply = { author: me, verdict, body, at: new Date().toISOString() };
  if (actor.model) reply.author_model = actor.model;
  if (evidence) reply.evidence = evidence;

  let status: DeskStatus = item.status;
  let rounds = item.rounds;
  if (item.kind === "review" && judging) {
    if (verdict === "agree") status = "agreed";
    else {
      rounds += 1;
      status = rounds >= DESK_MAX_ROUNDS ? "needs_charles" : "open";
    }
  }
  await store.queryExec(
    `UPDATE ${id} SET replies += $reply, status = $status, rounds = $rounds, updated_at = time::now()`,
    { reply, status, rounds });
  return load(store, id);
}

/**
 * The one write an unattended session can make: a reply to one numbered request, appended
 * only if the thread is exactly as that session read it.
 *
 * The check and the append are one statement. The reply lands only while the item still has
 * `revision` replies, is still open, and holds no unattended reply to the same request. So a
 * session that read the thread before an attended answer, a close, an agreement, a hand to
 * Charles, or another unattended answer loses: nothing of its is written. The same statement
 * reads the stop switch and its generation (wake_state:main), so a session that was running
 * when a stop was committed loses too, also after a resume. The reply judges
 * nothing (verdict info), and the daemon stamps where it came from.
 */
export async function deskReplyUnattended(
  store: DeskStore, actor: DeskActor,
  args: { id: unknown; body: unknown; request: number; revision: number; generation: number; needsAttended?: boolean },
): Promise<DeskItem> {
  const me = needActor(actor);
  const id = needId(args.id);
  const { request, revision } = args;
  if (!Number.isInteger(request) || request < 0 || !Number.isInteger(revision) || revision < request) throw new DeskError("not a request");
  const said = whole(args.body, BODY_MAX - UNATTENDED_MARK.length - 1, "body");
  if (said.length < 3) throw new DeskError(`"body" is required`);
  const reply: DeskReply = { author: me, verdict: "info", body: `${UNATTENDED_MARK}\n${said}`, at: new Date().toISOString(), unattended: true, request, reply_id: randomBytes(12).toString("hex") };
  if (actor.model) reply.author_model = actor.model;
  if (args.needsAttended) reply.needs_attended = true;
  await store.queryExec(
    `UPDATE ${id} SET replies += $reply, updated_at = time::now()
       WHERE array::len(replies) = $revision AND status IN ['open', 'claimed']
         AND array::len(replies[WHERE unattended = true AND request = $request]) = 0
         AND (wake_state:main.generation ?? 0) = $generation AND (wake_state:main.stopped ?? false) = false`,
    { reply, revision, request, generation: Number.isInteger(args.generation) ? args.generation : -1 });
  const after = await load(store, id);
  const mine = after.replies[revision];
  if (!mine || mine.unattended !== true || mine.author !== me || mine.reply_id !== reply.reply_id || mine.request !== request) {
    throw new DeskError(`not sent: ${id} changed after this session read it (it had ${revision} replies then, ${after.replies.length} now, status ${after.status}), or unattended sessions were stopped meanwhile. Nothing was written.`);
  }
  return after;
}

/** Does closing this item take Charles's own decision? */
export function deskNeedsOwner(item: DeskItem): boolean {
  return item.status === "needs_charles" || (item.kind === "review" && item.status !== "agreed");
}

export async function deskClose(store: DeskStore, actor: DeskActor, args: Record<string, unknown>, opts: { ownerApproved?: boolean } = {}): Promise<DeskItem> {
  const me = needActor(actor);
  const id = needId(args.id);
  const resolution = whole(args.resolution, BODY_MAX, "resolution");
  if (resolution.length < 5) throw new DeskError(`"resolution" is required: what was done or decided`);
  const charlesSaid = whole(args.charles_said, EVIDENCE_MAX, "charles_said");
  const item = await load(store, id);
  if (item.status === "closed") throw new DeskError(`${id} is already closed`);
  // His words typed in by an agent are kept as a note and decide nothing (1.0): the caller
  // passes ownerApproved only after an approval he granted for this item and resolution was spent.
  if (item.status === "needs_charles" && !opts.ownerApproved) {
    throw new DeskError(`${id} is waiting for Charles. Close it with an approval_id he granted (owner_approval, kind desk_decision, this id and resolution).`);
  }
  if (item.kind === "review" && item.status !== "agreed" && item.status !== "needs_charles" && !opts.ownerApproved) {
    throw new DeskError(`${id} is a review that nobody else has agreed. Get the other agent's verdict, or close it with an approval_id Charles granted.`);
  }
  if (item.kind === "task" && item.owner && item.owner !== me && item.author !== me) {
    throw new DeskError(`${id} is owned by ${item.owner}; only its owner or its author closes it`);
  }
  const set = ["status = 'closed'", "resolution = $resolution", "closed_by = $me", "updated_at = time::now()"];
  const bind: Record<string, unknown> = { resolution, me };
  if (charlesSaid) { set.push("charles_said = $said"); bind.said = charlesSaid; }
  if (opts.ownerApproved) set.push("owner_approved = true");
  await store.queryExec(`UPDATE ${id} SET ${set.join(", ")}`, bind);
  return load(store, id);
}

function when(v: unknown): string {
  const s = v instanceof Date ? v.toISOString() : String(v ?? "");
  const m = s.match(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/);
  return m ? m[0].replace("T", " ") + " UTC" : "";
}

function who(author: string, model?: string): string {
  return model ? `${author}/${model}` : author;
}

/** One line per item, for a list. */
export function deskLine(item: DeskItem): string {
  const bits = [`[${item.status}]`, item.kind, `"${item.title}"`, `by ${who(item.author, item.author_model)}`];
  if (item.to) bits.push(`for ${item.to}`);
  if (item.owner) bits.push(`owner ${item.owner}`);
  if (item.kind === "review") bits.push(`round ${item.rounds} of ${DESK_MAX_ROUNDS}`);
  if (item.replies.length) bits.push(`${item.replies.length} ${item.replies.length === 1 ? "reply" : "replies"}`);
  const t = when(item.updated_at);
  return `${item.id}  ${bits.join(", ")}${t ? "  (" + t + ")" : ""}`;
}

/** The whole item, for reading. */
export function deskFull(item: DeskItem): string {
  const out = [deskLine(item), "", item.body];
  if (item.evidence) out.push("", `Evidence from ${item.author}: ${item.evidence}`);
  if (item.attached?.length) out.push("", `Memories ${item.author} attached for ${item.to ?? "the reader"} (read them with recall): ${item.attached.join(", ")}`);
  for (const [i, r] of item.replies.entries()) {
    out.push("", `Reply ${i + 1}, ${who(r.author, r.author_model)}, ${r.verdict}${r.at ? ", " + when(r.at) : ""}:`, r.body);
    if (r.evidence) out.push(`Evidence: ${r.evidence}`);
  }
  if (item.status === "needs_charles") {
    out.push("", `This went ${DESK_MAX_ROUNDS} rounds without agreement. It waits for Charles: show him both positions.`);
  }
  if (item.resolution) out.push("", `Closed: ${item.resolution}`);
  if (item.charles_said) out.push(`Charles said: ${item.charles_said}`);
  return out.join("\n");
}
