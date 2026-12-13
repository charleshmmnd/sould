/**
 * Tracked obligations (Sould 1.0).
 *
 * Something that was asked for stays on record until somebody other than the one who did it has
 * checked it. An obligation survives a crash, a restart and a change of model because it is a
 * row, and every session of its owner is shown it again until it is verified.
 *
 * Rules, enforced here and in the write statements, not by good intentions:
 *   - Only the owner can claim it done, and a claim says what was done and what shows it.
 *   - Only a different agent can verify, and it verifies one claim, by that claim's id, at
 *     the revision it read. The owner's own session, attended or not, writes under the
 *     owner's name and so cannot. A verification says what was checked, what was expected
 *     and what was observed; one that copies the claim is refused.
 *   - Every change is one statement that checks the state, the revision and the claim it
 *     was decided on, so a decision made on an older state writes nothing.
 *   - Anyone can reopen a claimed or verified one by saying what regressed. History is kept,
 *     and a reopen ends the pending review and any approval asked for the older state.
 *   - It is dropped only with an approval Charles granted himself for this obligation at
 *     this revision (src/engine/owner.ts). Otherwise forgetting would be one tool call away.
 *   - Who asked is written by the agent that recorded it. "charles" there is a report, shown
 *     as not confirmed, never as his word.
 *   - Nothing here is ever deleted, and no amount of time closes one.
 *
 * Each claim puts its own review on the desk for the named verifier (src/engine/desk.ts), so
 * the other model is woken the way any review wakes it, and the review stays in its feed
 * until it is answered. The review belongs to that one claim: "agree" with evidence verifies
 * that claim only, "changes" or "disagree" reopens. An info reply, a wake or an
 * acknowledgment verifies nothing.
 *
 * Nothing here sends, publishes, deploys or spends.
 */

import { randomBytes } from "node:crypto";
import { accessFor, mayRead } from "./access.js";
import { deskPost, deskRead, deskReply, type DeskItem, type DeskStore } from "./desk.js";

export type ObligationStore = DeskStore;
export const OBLIGATION_STATES = ["open", "claimed_done", "verified", "reopened", "dropped"] as const;
export type ObligationStatus = (typeof OBLIGATION_STATES)[number];
/** The states in which its owner still owes work or an answer. */
export const OBLIGATION_OWED: readonly ObligationStatus[] = ["open", "reopened", "claimed_done"];
/** A claim nobody has verified after this long is shown to Charles. */
export const UNVERIFIED_ALERT_MS = 3 * 24 * 3600_000;

const ID_RE = /^obligation:[a-zA-Z0-9_]+$/;
const TITLE_MAX = 200;
const TEXT_MAX = 4000;
const EVIDENCE_MAX = 2000;
const LIST_MAX = 100;
const AGENT_RE = /^[a-z0-9][a-z0-9._-]{1,63}$/;
const PRIVACY = ["general", "business", "personal", "family", "legal", "financial"];
/** The three things a verification states. Different words from the claim prove nothing; these say what was done. */
export const VERIFY_LABELS = ["Checked:", "Expected:", "Observed:"] as const;
const fold = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();

export interface ObligationEvent {
  what: "opened" | "claimed" | "verified" | "reopened" | "dropped";
  by: string;
  by_model?: string;
  at: string;
  note?: string;
  evidence?: string;
  /** On a claim: exactly what the claim covers (a version, a commit, a page address). The verification has to name it. */
  target?: string;
  /** On a claim: the proof criteria as they stood when it was made. */
  criteria?: string;
  /** A random id, so a writer can tell its own event from another's written in the same instant. */
  event_id: string;
}

export interface Obligation {
  id: string;
  title: string;
  /** What was asked, in the asker's words where they are known. */
  asked: string;
  /** Who asked: "charles" or an agent. Written by the agent that recorded it, so it is a note of origin, not proof. */
  asked_by: string;
  recorded_by: string;
  owner: string;
  project?: string;
  /** What proof completes it, written when it is opened. */
  evidence_required: string;
  status: ObligationStatus;
  history: ObligationEvent[];
  /** The number of events so far. Every change is decided on one revision and writes only if it still stands. */
  revision: number;
  /** The desk review asking for verification, when a claim has been made. */
  review_item?: string;
  verifier?: string;
  verified_by?: string;
  /** The id of the claim now waiting to be verified. A verification names it. */
  claim_id?: string;
  /** Who may read it: the same classes memories carry. The verifier must be allowed this class. */
  privacy: string;
  created_at?: unknown;
  updated_at?: unknown;
}

export interface ObligationActor { agent: string; model?: string }
export class ObligationError extends Error {}

const clean = (v: unknown, max: number): string => (typeof v === "string" ? v.trim().slice(0, max) : "");
function whole(v: unknown, max: number, field: string): string {
  const t = typeof v === "string" ? v.trim() : "";
  if (t.length > max) throw new ObligationError(`"${field}" is ${t.length} characters and at most ${max} are kept. Nothing was saved.`);
  return t;
}
function needId(v: unknown): string {
  const id = clean(v, 80);
  if (!ID_RE.test(id)) throw new ObligationError(`"id" must be an obligation id such as obligation:abc123 (got "${id.slice(0, 40)}")`);
  return id;
}
function needActor(actor: ObligationActor): string {
  if (!actor.agent || actor.agent === "unknown") throw new ObligationError("an obligation needs to know who is writing. Start the Sould tool client with SOULD_AGENT set.");
  return actor.agent;
}
function event(what: ObligationEvent["what"], actor: ObligationActor, extra: { note?: string; evidence?: string; target?: string; criteria?: string } = {}): ObligationEvent {
  const e: ObligationEvent = { what, by: actor.agent, at: new Date().toISOString(), event_id: randomBytes(12).toString("hex") };
  if (actor.model) e.by_model = actor.model;
  if (extra.note) e.note = extra.note;
  if (extra.evidence) e.evidence = extra.evidence;
  if (extra.target) e.target = extra.target;
  if (extra.criteria) e.criteria = extra.criteria;
  return e;
}
function normalize(row: Record<string, unknown>): Obligation {
  return {
    ...(row as unknown as Obligation),
    id: String(row.id ?? ""),
    history: Array.isArray(row.history) ? (row.history as ObligationEvent[]) : [],
    revision: Array.isArray(row.history) ? row.history.length : 0,
    privacy: typeof row.privacy === "string" && row.privacy ? row.privacy : "business",
    status: (OBLIGATION_STATES as readonly string[]).includes(String(row.status)) ? (row.status as ObligationStatus) : "open",
  };
}
async function load(store: ObligationStore, id: string): Promise<Obligation> {
  const rows = await store.queryFirst<Record<string, unknown>>(`SELECT * FROM ${id}`);
  if (!rows[0]) throw new ObligationError(`no obligation ${id}`);
  return normalize(rows[0]);
}
/** Did my event land as the newest one? The write statements are conditional, so this is how a writer learns it lost. */
function landed(o: Obligation, e: ObligationEvent): boolean {
  return o.history[o.history.length - 1]?.event_id === e.event_id;
}

export async function obligationOpen(store: ObligationStore, actor: ObligationActor, args: Record<string, unknown>): Promise<Obligation> {
  const me = needActor(actor);
  const title = whole(args.title, TITLE_MAX, "title");
  const asked = whole(args.asked ?? args.body, TEXT_MAX, "asked");
  const evidenceRequired = whole(args.evidence_required, EVIDENCE_MAX, "evidence_required");
  if (title.length < 4) throw new ObligationError(`"title" is required: one short line saying what is owed`);
  if (asked.length < 10) throw new ObligationError(`"asked" is required: what was asked, in the asker's own words where you have them`);
  if (evidenceRequired.length < 10) throw new ObligationError(`"evidence_required" is required: what proof will show it is done (a command and its result, a live page, a count)`);
  const owner = clean(args.owner, 64).toLowerCase() || me;
  const askedBy = clean(args.asked_by, 64).toLowerCase() || me;
  if (!AGENT_RE.test(owner) || owner === "charles") throw new ObligationError(`"owner" must be the agent that will do it (for example claude-code, astra, codex)`);
  if (!AGENT_RE.test(askedBy)) throw new ObligationError(`"asked_by" must be charles or an agent's name`);
  const privacy = clean(args.privacy, 20).toLowerCase() || "business";
  if (!PRIVACY.includes(privacy)) throw new ObligationError(`"privacy" must be one of: ${PRIVACY.join(", ")}`);
  const record: Record<string, unknown> = {
    title, asked, asked_by: askedBy, recorded_by: me, owner, evidence_required: evidenceRequired, status: "open", privacy,
    history: [event("opened", actor, { note: askedBy === me ? undefined : `asked by ${askedBy} as reported by ${me}${askedBy === "charles" ? " (not confirmed by him)" : ""}` })],
  };
  const project = clean(args.project, 80);
  if (project) record.project = project;
  const rows = await store.queryFirst<Record<string, unknown>>(`CREATE obligation CONTENT $record RETURN AFTER`, { record });
  if (!rows[0]) throw new ObligationError("the obligation was not saved");
  return normalize(rows[0]);
}

export async function obligationRead(store: ObligationStore, args: Record<string, unknown>): Promise<Obligation> {
  return load(store, needId(args.id));
}

export async function obligationList(store: ObligationStore, args: Record<string, unknown> = {}): Promise<Obligation[]> {
  const where: string[] = [];
  const bind: Record<string, unknown> = {};
  const status = clean(args.status, 20);
  if (status === "all") { /* everything */ }
  else if (status) { where.push("status = $status"); bind.status = status; }
  else where.push("status IN ['open', 'reopened', 'claimed_done']");
  const owner = clean(args.owner, 64).toLowerCase();
  if (owner) { where.push("owner = $owner"); bind.owner = owner; }
  const rows = await store.queryFirst<Record<string, unknown>>(
    `SELECT * FROM obligation ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY updated_at DESC LIMIT ${LIST_MAX}`, bind);
  return rows.map(normalize);
}

function reviewBody(o: Obligation, evidence: string, done: string, target: string): string {
  return [
    `${o.owner} says this obligation is done and asks you to check it yourself.`,
    "", `Obligation: ${o.id}, claim ${o.claim_id}, revision ${o.revision}`, `What was asked (by ${o.asked_by}): ${o.asked}`,
    "", `Proof that was required when it was opened: ${o.evidence_required}`,
    "", `Target of this claim (your check has to be made on this, and name it): ${target}`,
    "", `What ${o.owner} did: ${done}`, `What ${o.owner} says shows it: ${evidence}`,
    "", `To verify: reply "agree", and in "evidence" write three lines: "Checked: ..." (what you ran or read yourself, naming the target above), "Expected: ..." (what the proof required), "Observed: ..." (what you saw). To send it back: reply "changes" or "disagree" and say what failed. If you cannot reach what you would need to check, say so with "info": the claim stays pending. Repeating the claim is not a check.`,
  ].join("\n").slice(0, 5900);
}

/**
 * The owner says it is done. The claim is recorded and a review for the verifier goes on the
 * desk, so the other model is woken and can answer there.
 */
export async function obligationClaim(store: ObligationStore, actor: ObligationActor, args: Record<string, unknown>): Promise<{ obligation: Obligation; review: DeskItem }> {
  const me = needActor(actor);
  const id = needId(args.id);
  const done = whole(args.done ?? args.body, TEXT_MAX, "done");
  const evidence = whole(args.evidence, EVIDENCE_MAX, "evidence");
  if (done.length < 10) throw new ObligationError(`"done" is required: what was done`);
  if (evidence.length < 20) throw new ObligationError(`"evidence" is required: what you ran or read and what it showed. A claim without it is not recorded.`);
  const target = whole(args.target, 200, "target");
  if (target.length < 3) throw new ObligationError(`"target" is required: exactly what this claim covers, so the check is made on the same thing (a version, a commit, a page address)`);
  const before = await load(store, id);
  if (before.owner !== me) throw new ObligationError(`${id} is owned by ${before.owner}; only its owner can claim it done`);
  if (before.status !== "open" && before.status !== "reopened") throw new ObligationError(`${id} is ${before.status}; only an open or reopened obligation can be claimed done`);
  let verifier = clean(args.verifier, 64).toLowerCase() || before.verifier || "";
  if (!verifier && before.asked_by !== me && before.asked_by !== "charles") verifier = before.asked_by;
  if (!AGENT_RE.test(verifier) || verifier === me || verifier === "charles") throw new ObligationError(`"verifier" is required: the other agent that will check it (not ${me})`);

  // The verifier must be allowed to read what the review will quote.
  if (!mayRead(accessFor(verifier), before.privacy)) throw new ObligationError(`${id} is classed "${before.privacy}", which ${verifier} may not read. Name a verifier that may, or have Charles change its class.`);

  const e = event("claimed", actor, { note: done, evidence, target, criteria: before.evidence_required });
  await store.queryExec(
    `UPDATE ${id} SET status = 'claimed_done', verifier = $verifier, claim_id = $claim, history += $e, updated_at = time::now()
       WHERE owner = $me AND status IN ['open', 'reopened'] AND array::len(history) = $revision`, { e, me, verifier, claim: e.event_id, revision: before.revision });
  const after = await load(store, id);
  if (!landed(after, e)) throw new ObligationError(`${id} changed while it was being claimed (it is ${after.status}). Nothing was recorded.`);

  // This claim's own review. It names the claim, so an answer to it can verify nothing else.
  const review = await deskPost(store, actor, { kind: "review", to: verifier, title: `Verify: ${after.title}`.slice(0, 200), body: reviewBody(after, evidence, done, target), evidence, project: after.project });
  await store.queryExec(`UPDATE ${review.id} SET obligation = $id, claim_id = $claim`, { id, claim: e.event_id });
  await store.queryExec(`UPDATE ${id} SET review_item = $review WHERE claim_id = $claim`, { review: review.id, claim: e.event_id });
  return { obligation: await load(store, id), review };
}

const EMPTY_WORDS = /^(pending|todo|tbd|n\/?a|none|nothing|unknown|same|ok|yes|done|see above|as claimed|\.+|-+)?$/i;

/**
 * Why this text is not a verification, or "" when it is one. What can be checked in text is
 * checked: all three parts are there and each says something, the claim's target is named,
 * and it is not the claim copied. Whether the check was really made cannot be read from
 * text; that is why it is kept on record under the verifier's name and shown to the owner.
 */
export function verifyProblem(evidence: string, o: Obligation): string {
  const how = `Write three lines in "evidence": "Checked: ..." (what you ran or read yourself, naming the claim's target), "Expected: ...", "Observed: ...".`;
  if (evidence.length < 40) return `a verification says what you checked yourself. ${how}`;
  const missing = VERIFY_LABELS.filter((l) => !evidence.toLowerCase().includes(l.toLowerCase()));
  if (missing.length) return `"evidence" is missing ${missing.join(" and ")} ${how}`;
  // Each part has to say something: the text after its label, up to the next label.
  const lower = evidence.toLowerCase();
  const at = VERIFY_LABELS.map((l) => ({ l, i: lower.indexOf(l.toLowerCase()) })).sort((x, y) => x.i - y.i);
  for (const [n, part] of at.entries()) {
    const text = evidence.slice(part.i + part.l.length, n + 1 < at.length ? at[n + 1]!.i : undefined).replace(/\s+/g, " ").trim();
    if (text.length < 12 || EMPTY_WORDS.test(text.replace(/[.!]+$/, ""))) return `"${part.l}" says nothing yet ("${text.slice(0, 30)}"). If you could not make the check, reply with info and the claim stays pending.`;
  }
  const claim = [...o.history].reverse().find((h) => h.what === "claimed");
  if (claim?.target && !fold(evidence).includes(fold(claim.target))) return `the check has to be made on the claim's target and name it: ${claim.target}`;
  // Compared without the three labels, so a copied claim with the labels put around it is still a copy.
  const mine = fold(VERIFY_LABELS.reduce((t, l) => t.replace(new RegExp(l, "gi"), " "), evidence));
  // What is left when the claim's own words are taken out, however often they were pasted in.
  let rest = mine;
  for (const t of [claim?.evidence, claim?.note]) if (t && fold(t).length >= 12) rest = rest.split(fold(t)).join(" ");
  if (rest.replace(/\s+/g, " ").trim().length < mine.length * 0.4) return `that evidence repeats the claim. Say what you ran or read yourself and what it showed.`;
  return "";
}

/** A different agent checked one claim. */
export async function obligationVerify(store: ObligationStore, actor: ObligationActor, args: Record<string, unknown>): Promise<Obligation> {
  const me = needActor(actor);
  const id = needId(args.id);
  const evidence = whole(args.evidence, EVIDENCE_MAX, "evidence");
  const claim = clean(args.claim_id, 40);
  const before = await load(store, id);
  if (before.owner === me) throw new ObligationError(`${id} is ${me}'s own obligation. It is verified by a different agent, never by its owner.`);
  if (before.status !== "claimed_done") throw new ObligationError(`${id} is ${before.status}; only a claimed obligation can be verified`);
  if (!claim) throw new ObligationError(`"claim_id" is required: the claim you checked (read the obligation; it is ${before.claim_id})`);
  if (claim !== before.claim_id) throw new ObligationError(`${id} has a newer claim than the one you checked. Read it again and check that one.`);
  if (before.verifier && before.verifier !== me) throw new ObligationError(`${id} was left for ${before.verifier} to verify`);
  const problem = verifyProblem(evidence, before);
  if (problem) throw new ObligationError(problem);
  const e = event("verified", actor, { note: clean(args.note ?? args.body, TEXT_MAX) || undefined, evidence });
  await store.queryExec(
    `UPDATE ${id} SET status = 'verified', verified_by = $me, history += $e, updated_at = time::now()
       WHERE status = 'claimed_done' AND owner != $me AND (verifier IS NONE OR verifier = $me) AND claim_id = $claim AND array::len(history) = $revision`,
    { e, me, claim, revision: before.revision });
  const after = await load(store, id);
  if (!landed(after, e)) throw new ObligationError(`${id} changed while it was being verified (it is ${after.status}). Nothing was recorded.`);
  return after;
}

/** It regressed, or the claim does not hold. Anyone can say so, with what they saw. */
export async function obligationReopen(store: ObligationStore, actor: ObligationActor, args: Record<string, unknown>): Promise<Obligation> {
  needActor(actor);
  const id = needId(args.id);
  const evidence = whole(args.evidence, EVIDENCE_MAX, "evidence");
  if (evidence.length < 10) throw new ObligationError(`"evidence" is required: what you saw that shows it is not done`);
  const before = await load(store, id);
  if (before.status !== "claimed_done" && before.status !== "verified") throw new ObligationError(`${id} is ${before.status}; only a claimed or verified obligation can be reopened`);
  const e = event("reopened", actor, { note: clean(args.note ?? args.body, TEXT_MAX) || undefined, evidence });
  await store.queryExec(
    `UPDATE ${id} SET status = 'reopened', verified_by = NONE, claim_id = NONE, history += $e, updated_at = time::now()
       WHERE status IN ['claimed_done', 'verified'] AND array::len(history) = $revision`, { e, revision: before.revision });
  const after = await load(store, id);
  if (!landed(after, e)) throw new ObligationError(`${id} changed while it was being reopened (it is ${after.status}). Nothing was recorded.`);
  // The review of the older claim verifies nothing now. It is ended by the record itself, and says why.
  if (before.review_item && /^desk_item:[a-zA-Z0-9_]+$/.test(before.review_item)) {
    await store.queryExec(
      `UPDATE ${before.review_item} SET status = 'closed', closed_by = 'sould', resolution = $why, updated_at = time::now() WHERE obligation = $id AND status != 'closed'`,
      { id, why: `${id} was reopened by ${actor.agent}, so this review of the older claim no longer verifies anything. A new claim brings a new review.` });
  }
  return after;
}

/** It will not be done. Only after Charles approved exactly this id and reason. */
export async function obligationDrop(store: ObligationStore, actor: ObligationActor, args: Record<string, unknown>, opts: { ownerApproved?: boolean } = {}): Promise<Obligation> {
  needActor(actor);
  const id = needId(args.id);
  const reason = whole(args.reason, TEXT_MAX, "reason");
  if (reason.length < 5) throw new ObligationError(`"reason" is required`);
  const before = await load(store, id);
  if (!opts.ownerApproved) throw new ObligationError(`${id} can be dropped only with an approval_id Charles granted (owner_approval, kind drop_obligation, id ${id}, revision ${before.revision}, and this reason). Until then it stays owed.`);
  if (Number(args.revision) !== before.revision) throw new ObligationError(`${id} changed since that approval was asked (it is at revision ${before.revision}). Ask again for the state it is in now.`);
  if (before.status === "dropped") throw new ObligationError(`${id} is already dropped`);
  if (before.status === "verified") throw new ObligationError(`${id} is verified; there is nothing to drop`);
  const e = event("dropped", actor, { note: reason });
  await store.queryExec(
    `UPDATE ${id} SET status = 'dropped', owner_approved = true, history += $e, updated_at = time::now()
       WHERE status IN ['open', 'reopened', 'claimed_done'] AND array::len(history) = $revision`, { e, revision: before.revision });
  const after = await load(store, id);
  if (!landed(after, e)) throw new ObligationError(`${id} changed while it was being dropped (it is ${after.status}). Nothing was recorded.`);
  return after;
}

type Linked = DeskItem & { obligation?: unknown; claim_id?: unknown };

/**
 * Before a judging reply is written on a review that belongs to a claim: is it a verification
 * that can stand? Returns why not, or "". Checked first, so a refused agreement never shows on
 * the desk as one.
 */
export async function obligationReplyProblem(store: ObligationStore, actor: ObligationActor, item: Linked, args: Record<string, unknown>): Promise<string> {
  const id = typeof item.obligation === "string" ? item.obligation : "";
  if (!ID_RE.test(id) || item.kind !== "review" || clean(args.verdict, 20) !== "agree") return "";
  const o = await load(store, id).catch(() => null);
  if (!o) return "";
  if (o.owner === actor.agent) return `${id} is ${actor.agent}'s own obligation. A different agent verifies it.`;
  if (o.verifier && o.verifier !== actor.agent) return `${id} was left for ${o.verifier} to verify, not ${actor.agent}.`;
  // The same verifier answering again after its verification was recorded and the desk reply was not: let it finish.
  if (o.status === "verified" && o.claim_id === item.claim_id && o.verified_by === actor.agent) return "";
  if (o.status !== "claimed_done" || o.claim_id !== item.claim_id) return `this review belongs to an older claim on ${id}, which is now ${o.status}. Nothing here can be verified. Look for the newer review.`;
  return verifyProblem(clean(args.evidence, EVIDENCE_MAX), o);
}

/**
 * A judging reply landed on a claim's review. "agree" verifies that claim and no other;
 * "changes" or "disagree" reopens. Returns what happened, or null when the reply changes
 * nothing (an info reply, another kind of item, a claim that is no longer the current one).
 */
export async function obligationFromDeskReply(
  store: ObligationStore, actor: ObligationActor, item: Linked, args: Record<string, unknown>,
): Promise<{ obligation: Obligation; outcome: "verified" | "reopened" } | null> {
  const id = typeof item.obligation === "string" ? item.obligation : "";
  const claim = typeof item.claim_id === "string" ? item.claim_id : "";
  const verdict = clean(args.verdict, 20) || "info";
  if (!ID_RE.test(id) || !claim || item.kind !== "review" || verdict === "info") return null;
  const o = await load(store, id).catch(() => null);
  if (!o || o.status !== "claimed_done" || o.claim_id !== claim || o.owner === actor.agent || (o.verifier && o.verifier !== actor.agent)) return null;
  try {
    if (verdict === "agree") {
      return { obligation: await obligationVerify(store, actor, { id, claim_id: claim, evidence: args.evidence, note: `on ${item.id}` }), outcome: "verified" };
    }
    const why = clean(args.evidence, EVIDENCE_MAX) || clean(args.body, EVIDENCE_MAX);
    return { obligation: await obligationReopen(store, actor, { id, evidence: why, note: `sent back on ${item.id} (${verdict})` }), outcome: "reopened" };
  } catch (e) {
    if (e instanceof ObligationError) return null;
    throw e;
  }
}

/**
 * A reply on the desk, in the order that cannot leave a false agreement.
 *
 * An agreement on a claim's review is two writes: the obligation becomes verified, and the
 * desk item becomes agreed. The obligation goes first. If that conditional write loses, the
 * reply is refused and nothing is on the desk. If the process dies after it and before the
 * desk write, the obligation is verified once, the review is still open in the verifier's
 * inbox, and answering again finishes the desk write without a second history entry. The
 * desk never says agreed while the claim is unverified.
 *
 * "changes" and "disagree" go the other way round: the desk reply first, then the reopen
 * (which closes the review). A death between them leaves the review open and the claim
 * pending, both true.
 */
export async function deskReplyLinked(
  store: ObligationStore, actor: ObligationActor, args: Record<string, unknown>, hooks: { between?: () => void | Promise<void> } = {},
): Promise<{ item: DeskItem; done: { obligation: Obligation; outcome: "verified" | "reopened" } | null }> {
  const before = await deskRead(store, args) as Linked;
  const id = typeof before.obligation === "string" ? before.obligation : "";
  const verdict = clean(args.verdict, 20) || "info";
  if (!ID_RE.test(id) || before.kind !== "review" || verdict === "info") return { item: await deskReply(store, actor, args), done: null };
  if (verdict !== "agree") {
    const item = await deskReply(store, actor, args);
    await hooks.between?.();
    return { item, done: await obligationFromDeskReply(store, actor, before, args) };
  }
  const problem = await obligationReplyProblem(store, actor, before, args);
  if (problem) throw new ObligationError(`not recorded. ${problem}`);
  // The desk's own conditions for an agreement, checked before the obligation is touched.
  if (before.status === "closed" || before.status === "needs_charles") throw new ObligationError(`not recorded. ${before.id} is ${before.status}.`);
  if (before.author === actor.agent) throw new ObligationError("not recorded. A review cannot be agreed by the agent that asked for it.");
  let o = await load(store, id);
  const already = o.status === "verified" && o.claim_id === before.claim_id && o.verified_by === actor.agent;
  if (!already) {
    const done = await obligationFromDeskReply(store, actor, before, args);
    if (!done) throw new ObligationError(`not recorded. ${id} changed while you were answering (it is ${(await load(store, id)).status}). Nothing was written; read it again.`);
    o = done.obligation;
  }
  await hooks.between?.();
  return { item: await deskReply(store, actor, args), done: { obligation: o, outcome: "verified" } };
}

function when(v: unknown): string {
  const s = v instanceof Date ? v.toISOString() : String(v ?? "");
  const m = s.match(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/);
  return m ? m[0].replace("T", " ") + " UTC" : "";
}

/**
 * Since when has a claim stood unverified, in milliseconds, or 0 when none does. The clock
 * starts at the first claim after the last verification, so claiming again does not reset it.
 */
export function unverifiedSince(o: Obligation): number {
  if (o.status !== "claimed_done" && o.status !== "reopened") return 0;
  let first = 0;
  for (const e of o.history) {
    if (e.what === "verified") first = 0;
    else if (e.what === "claimed" && !first) first = Date.parse(e.at) || 0;
  }
  return first;
}

/** Who asked, with "charles" marked as a report unless he confirmed it himself. */
export function askedBy(o: Obligation): string {
  return o.asked_by === "charles" && o.recorded_by !== "charles" ? `charles (reported by ${o.recorded_by}, not confirmed)` : o.asked_by;
}

/** One line per obligation, for a list. */
export function obligationLine(o: Obligation): string {
  const bits = [`[${o.status}]`, `"${o.title}"`, `owner ${o.owner}`, `asked by ${askedBy(o)}`, `revision ${o.revision}`];
  if (o.status === "claimed_done" && o.verifier) bits.push(`waiting for ${o.verifier} to verify`);
  if (o.verified_by) bits.push(`verified by ${o.verified_by}`);
  const t = when(o.updated_at);
  return `${o.id}  ${bits.join(", ")}${t ? "  (" + t + ")" : ""}`;
}

/** The whole obligation, for reading. */
export function obligationFull(o: Obligation): string {
  const out = [obligationLine(o), "", `Asked: ${o.asked}`, `Proof required: ${o.evidence_required}`];
  if (o.status === "claimed_done") out.push(`Claim waiting to be verified: claim_id ${o.claim_id}, target: ${[...o.history].reverse().find((h) => h.what === "claimed")?.target ?? "not recorded"}`);
  if (o.review_item) out.push(`Review on the desk: ${o.review_item}`);
  out.push("", "History:");
  for (const e of o.history) {
    out.push(`- ${when(e.at)}  ${e.what} by ${e.by_model ? `${e.by}/${e.by_model}` : e.by}${e.target ? ` (target: ${e.target})` : ""}${e.note ? `: ${e.note}` : ""}`);
    if (e.evidence) out.push(`  Evidence: ${e.evidence}`);
  }
  return out.join("\n");
}

/**
 * What an agent is shown at the start of every session until its obligations are verified.
 * Short: ids, titles and what is owed next. Empty when nothing is owed.
 */
export function formatObligationContext(agent: string, all: Obligation[]): string {
  const mine = all.filter((o) => o.owner === agent && OBLIGATION_OWED.includes(o.status));
  const toVerify = all.filter((o) => o.status === "claimed_done" && o.verifier === agent && o.owner !== agent);
  if (mine.length === 0 && toVerify.length === 0) return "";
  const cut = (s: string) => s.replace(/\s+/g, " ").slice(0, 160);
  const lines: string[] = ["[OBLIGATIONS]", "These stay on record until a different agent has verified them. Closing the session does not close them. Use the obligation tool."];
  for (const o of mine.slice(0, 12)) {
    const next = o.status === "claimed_done" ? `claimed done, waiting for ${o.verifier ?? "a verifier"}` : o.status === "reopened" ? "REOPENED: do it again, then claim" : "owed: do it, then claim with evidence";
    lines.push(`- ${o.id}  ${cut(o.title)}  (${next}; asked by ${o.asked_by})`);
  }
  if (mine.length > 12) lines.push(`- and ${mine.length - 12} more: obligation action=list`);
  for (const o of toVerify.slice(0, 8)) lines.push(`- ${o.id}  ${cut(o.title)}  (yours to VERIFY for ${o.owner}: read it, check it yourself, then verify that claim or reopen)`);
  return lines.join("\n");
}
