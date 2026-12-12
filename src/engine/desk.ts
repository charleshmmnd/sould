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
 *
 * Nothing here sends, publishes, deploys or spends. The desk only records.
 */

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

export interface DeskReply {
  author: string;
  author_model?: string;
  verdict: DeskVerdict;
  body: string;
  evidence?: string;
  at: string;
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
  created_at?: unknown;
  updated_at?: unknown;
}

export interface DeskActor { agent: string; model?: string }

export class DeskError extends Error {}

function text(v: unknown, max: number): string {
  return typeof v === "string" ? v.trim().slice(0, max) : "";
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
  };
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
  const title = text(args.title, TITLE_MAX);
  const body = text(args.body, BODY_MAX);
  if (title.length < 4) throw new DeskError(`"title" is required (a short line saying what this is)`);
  if (kind !== "note" && body.length < 10) throw new DeskError(`"body" is required: say what is asked and what is already known`);
  const record: Record<string, unknown> = { kind, title, body, author, status: "open", rounds: 0, replies: [] };
  if (actor.model) record.author_model = actor.model;
  const to = text(args.to, 64).toLowerCase();
  if (to) record.to = to;
  const evidence = text(args.evidence, EVIDENCE_MAX);
  if (evidence) record.evidence = evidence;
  const project = text(args.project, 80);
  if (project) record.project = project;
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
  const body = text(args.body, BODY_MAX);
  if (body.length < 3) throw new DeskError(`"body" is required`);
  const evidence = text(args.evidence, EVIDENCE_MAX);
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

/** Does closing this item take Charles's own decision? */
export function deskNeedsOwner(item: DeskItem): boolean {
  return item.status === "needs_charles" || (item.kind === "review" && item.status !== "agreed");
}

export async function deskClose(store: DeskStore, actor: DeskActor, args: Record<string, unknown>, opts: { ownerApproved?: boolean } = {}): Promise<DeskItem> {
  const me = needActor(actor);
  const id = needId(args.id);
  const resolution = text(args.resolution, BODY_MAX);
  if (resolution.length < 5) throw new DeskError(`"resolution" is required: what was done or decided`);
  const charlesSaid = text(args.charles_said, EVIDENCE_MAX);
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
