#!/usr/bin/env node
// Runs the obligation rules and their races against a throwaway database (surrealkv, in a
// temporary folder, its own port): the real store class, the real obligation and desk code,
// the real statements. Nothing here touches the owner's memory, desk or obligations.
//   npm run build && node scripts/obligation-probe.mjs
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, existsSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const at = (p) => import(join(root, "dist", p));
const { SurrealStore } = await at("engine/surreal.js");
const { deskRead, deskReply, deskFeed, deskPost } = await at("engine/desk.js");
const O = await at("engine/obligations.js");
const { centerSnapshot } = await at("engine/center.js");
const { buildApp } = await at("gateway/index.js");
const { GatewayAuth } = await at("gateway/auth.js");
const DASHES = new RegExp("[" + String.fromCharCode(8211, 8212) + "]");

const BIN = process.env.SURREAL_BIN || join(homedir(), ".sould/cache/surreal-3.1.4/surreal");
if (!existsSync(BIN)) { console.error(`no surreal binary at ${BIN} (set SURREAL_BIN)`); process.exit(2); }
const DBPORT = 19796;
const dir = mkdtempSync(join(tmpdir(), "sould-obligation-probe-"));
const db = spawn(BIN, ["start", `surrealkv:${join(dir, "data")}`, "--bind", `127.0.0.1:${DBPORT}`, "--user", "probe", "--pass", "probe", "--log", "error"], { stdio: "ignore" });
let failed = 0;
const check = (name, ok, detail = "") => { console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  (" + String(detail).slice(0, 200) + ")" : ""}`); if (!ok) failed++; };
const ME = { agent: "claude-code" }, ASTRA = { agent: "astra" }, CODEX = { agent: "codex" };
const why = async (p) => { try { await p; return ""; } catch (e) { return String(e.message); } };
const GOOD = "Checked: curl of the live page https://example.test/p as a visitor.\nExpected: status 200 and the new price 19.99 in the page.\nObserved: status 200, the page shows 19.99 once.";
const CLAIM = { target: "https://example.test/p", done: "Changed the price in the template and published the page.", evidence: "curl https://example.test/p returned 200 and grep -c 19.99 gave 1" };

try {
  for (let i = 0; i < 50; i++) { try { if ((await fetch(`http://127.0.0.1:${DBPORT}/health`)).ok) break; } catch { /* not up yet */ } await new Promise((r) => setTimeout(r, 200)); }
  const store = new SurrealStore({ url: `ws://127.0.0.1:${DBPORT}/rpc`, httpUrl: `http://127.0.0.1:${DBPORT}`, user: "probe", pass: "probe", ns: "probe", db: "probe" }, { skipSupervisorRegister: true });
  await store.initialize();
  const open = (title, extra = {}) => O.obligationOpen(store, ME, { title, asked: "Fix the price on the product page, it shows the old one.", asked_by: "astra", evidence_required: "The live page shows 19.99 and returns 200.", ...extra });
  const read = (id) => O.obligationRead(store, { id });

  // 1. The plain path, through the desk, as Astra would do it with a desk-only key.
  let o = await open("plain path");
  check("opened: owed, revision 1, asked by astra as reported", o.status === "open" && o.revision === 1 && o.asked_by === "astra" && o.recorded_by === "claude-code");
  check("somebody else cannot claim it", /only its owner/.test(await why(O.obligationClaim(store, ASTRA, { id: o.id, ...CLAIM }))));
  check("a claim without evidence is not recorded", /evidence/.test(await why(O.obligationClaim(store, ME, { id: o.id, done: CLAIM.done, evidence: "done" }))) && (await read(o.id)).status === "open");
  let c = await O.obligationClaim(store, ME, { id: o.id, ...CLAIM });
  check("claimed: a review for astra is on the desk, tied to the obligation and the claim", c.obligation.status === "claimed_done" && c.review.to === "astra" && c.review.kind === "review" && (await deskRead(store, { id: c.review.id })).claim_id === c.obligation.claim_id);
  check("the review is in astra's feed (the durable inbox a key reads)", (await deskFeed(store, "astra")).some((i) => i.id === c.review.id));
  check("the owner cannot verify its own claim, by the tool", /never by its owner/.test(await why(O.obligationVerify(store, ME, { id: o.id, claim_id: c.obligation.claim_id, evidence: GOOD }))));
  check("the owner cannot verify by agreeing on the desk", /own obligation/.test(await O.obligationReplyProblem(store, ME, await deskRead(store, { id: c.review.id }), { verdict: "agree", evidence: GOOD })));
  let rv = await deskRead(store, { id: c.review.id });
  check("an agreement that repeats the claim is refused before it is written", /Checked|repeats/.test(await O.obligationReplyProblem(store, ASTRA, rv, { verdict: "agree", evidence: CLAIM.evidence + "  " })));
  check("an agreement without what was checked, expected and observed is refused", /missing/.test(await O.obligationReplyProblem(store, ASTRA, rv, { verdict: "agree", evidence: "I looked at it carefully and it all seems right to me, good work." })));
  await deskReply(store, ASTRA, { id: rv.id, verdict: "info", body: "Seen. I will look." });
  check("an acknowledgment verifies nothing", (await O.obligationFromDeskReply(store, ASTRA, rv, { verdict: "info", body: "Seen." })) === null && (await read(o.id)).status === "claimed_done");
  check("three lines that say nothing are refused", /says nothing/.test(await O.obligationReplyProblem(store, ASTRA, rv, { verdict: "agree", evidence: "Checked: pending\nExpected: pending\nObserved: pending for now" })));
  check("a check that does not name the claim's target is refused", /name it/.test(await O.obligationReplyProblem(store, ASTRA, rv, { verdict: "agree", evidence: "Checked: I fetched some page as a visitor.\nExpected: status 200 and the new price.\nObserved: status 200 and the new price." })));
  check("a third agent that is not the named verifier is refused on the desk", /left for astra/.test(await O.obligationReplyProblem(store, CODEX, rv, { verdict: "agree", evidence: GOOD })) && (await O.obligationFromDeskReply(store, CODEX, rv, { verdict: "agree", evidence: GOOD })) === null);
  await store.queryExec(`UPDATE ${o.id} SET status = 'verified', verified_by = 'codex' WHERE status = 'claimed_done' AND owner != 'codex' AND (verifier IS NONE OR verifier = 'codex') AND claim_id = $claim AND array::len(history) = 2`, { claim: c.obligation.claim_id });
  check("and the statement itself refuses a verifier that was not named", (await read(o.id)).status === "claimed_done");
  check("the claim records its target and the proof criteria as they stood", (await read(o.id)).history[1].target === "https://example.test/p" && /19.99/.test((await read(o.id)).history[1].criteria));
  check("a claim without a target is not recorded", /target/.test(await why(O.obligationClaim(store, ME, { id: (await open("no target")).id, done: CLAIM.done, evidence: CLAIM.evidence }))));
  check("a good verification passes the check", (await O.obligationReplyProblem(store, ASTRA, rv, { verdict: "agree", evidence: GOOD })) === "");
  await deskReply(store, ASTRA, { id: rv.id, verdict: "agree", body: "Checked it myself.", evidence: GOOD });
  let done = await O.obligationFromDeskReply(store, ASTRA, rv, { verdict: "agree", evidence: GOOD });
  o = await read(o.id);
  check("astra's agreement on the desk verifies it", done?.outcome === "verified" && o.status === "verified" && o.verified_by === "astra" && o.history.length === 3);
  check("a verified one is no longer shown to its owner at session start", O.formatObligationContext("claude-code", [o]) === "");

  // 2. Regression: reopen keeps the history and ends nothing silently.
  o = await O.obligationReopen(store, ASTRA, { id: o.id, evidence: "The page shows 24.99 again today." });
  check("a regression reopens it, with the whole history kept", o.status === "reopened" && o.history.map((h) => h.what).join() === "opened,claimed,verified,reopened" && !o.verified_by);
  check("and it is shown to its owner again", /REOPENED/.test(O.formatObligationContext("claude-code", [o])));

  // 3. Astra's schedule: verify(A) decided, then reopen, then claim B, then verify(A) lands.
  o = await open("stale verification");
  const a = await O.obligationClaim(store, ME, { id: o.id, ...CLAIM });
  const reviewA = await deskRead(store, { id: a.review.id });
  await deskReply(store, ASTRA, { id: reviewA.id, verdict: "changes", body: "The page still shows 24.99." });
  const back = await O.obligationFromDeskReply(store, ASTRA, reviewA, { verdict: "changes", body: "The page still shows 24.99." });
  check("changes on the review reopens it", back?.outcome === "reopened");
  check("the reopen ended the old review, and the review says why", (await deskRead(store, { id: reviewA.id })).status === "closed" && /reopened/.test((await deskRead(store, { id: reviewA.id })).resolution));
  const b = await O.obligationClaim(store, ME, { id: o.id, target: "https://example.test/p", done: "Fixed the second template too and published.", evidence: "curl returned 200 and grep -c 19.99 gave 2 on both pages" });
  check("claim B has its own id and its own review", b.obligation.claim_id !== a.obligation.claim_id && b.review.id !== a.review.id);
  check("verify(A) after reopen and claim B: refused by the tool", /newer claim/.test(await why(O.obligationVerify(store, ASTRA, { id: o.id, claim_id: a.obligation.claim_id, evidence: GOOD }))));
  check("verify(A) through the old review: nothing verified", (await O.obligationFromDeskReply(store, ASTRA, reviewA, { verdict: "agree", evidence: GOOD })) === null && (await read(o.id)).status === "claimed_done");
  check("and the desk would refuse that agreement before writing it", /older claim/.test(await O.obligationReplyProblem(store, ASTRA, reviewA, { verdict: "agree", evidence: GOOD })));
  // The statement alone, with A's claim id and A's revision, as a writer past every check would reach it.
  await store.queryExec(`UPDATE ${o.id} SET status = 'verified', verified_by = 'astra' WHERE status = 'claimed_done' AND owner != 'astra' AND claim_id = $claim AND array::len(history) = $revision`, { claim: a.obligation.claim_id, revision: a.obligation.revision });
  check("the statement itself refuses the stale claim id and revision", (await read(o.id)).status === "claimed_done");
  check("the clock did not restart with the second claim", O.unverifiedSince(await read(o.id)) === Date.parse(a.obligation.history[1].at));

  // 4. Two verifiers at once, and a verifier racing a reopen.
  const both = await Promise.allSettled([
    O.obligationVerify(store, ASTRA, { id: o.id, claim_id: b.obligation.claim_id, evidence: GOOD }),
    O.obligationReopen(store, CODEX, { id: o.id, evidence: "The second page is still wrong." }),
  ]);
  const fin = await read(o.id);
  check("verify and reopen at once: one of them stands, and the loser is told", both.filter((r) => r.status === "fulfilled").length >= 1 && fin.history.length === (both.every((r) => r.status === "fulfilled") ? 6 : 5), `${both.map((r) => r.status).join(",")}; now ${fin.status}, ${fin.history.map((h) => h.what).join(">")}`);
  check("a verifier other than the named one is refused", await (async () => { const x = await open("named verifier"); const cl = await O.obligationClaim(store, ME, { id: x.id, ...CLAIM }); return /left for astra/.test(await why(O.obligationVerify(store, CODEX, { id: x.id, claim_id: cl.obligation.claim_id, evidence: GOOD }))); })());

  // 5. Dropping, and privacy.
  o = await open("drop me");
  check("no approval: not dropped, still owed", /approval_id Charles granted/.test(await why(O.obligationDrop(store, ME, { id: o.id, reason: "No longer wanted." }))) && (await read(o.id)).status === "open");
  await O.obligationClaim(store, ME, { id: o.id, ...CLAIM });
  check("an approval asked at an older revision does not fit after a change", /changed since/.test(await why(O.obligationDrop(store, ME, { id: o.id, reason: "No longer wanted.", revision: 1 }, { ownerApproved: true }))) && (await read(o.id)).status === "claimed_done");
  check("with the owner's approval for this revision it is dropped, and kept on record", (await O.obligationDrop(store, ME, { id: o.id, reason: "No longer wanted.", revision: 2 }, { ownerApproved: true })).status === "dropped" && (await read(o.id)).history.length === 3);
  o = await open("private", { privacy: "legal" });
  check("a verifier that may not read the class is refused at the claim", /may not read/.test(await why(O.obligationClaim(store, ME, { id: o.id, ...CLAIM, verifier: "astra" }))) && (await read(o.id)).status === "open");
  check("asked_by charles is stored as a report, not his word", /not confirmed/.test(O.obligationLine(await open("from charles", { asked_by: "charles" }))));
  check("nothing was deleted", (await O.obligationList(store, { status: "all" })).length === 7);

  // 6. The Command Center's reading of this same data, then through the gateway's real routes.
  const stale = await open("reopened leaves safe to ignore");
  const sc = await O.obligationClaim(store, ME, { id: stale.id, ...CLAIM });
  await O.obligationVerify(store, ASTRA, { id: stale.id, claim_id: sc.obligation.claim_id, evidence: GOOD });
  let snap = await centerSnapshot(store, { detail: true });
  check("a verified obligation is listed as safe to ignore", snap.obligations.done.some((r) => r.id === stale.id));
  await O.obligationReopen(store, CODEX, { id: stale.id, evidence: "It broke again this morning." });
  snap = await centerSnapshot(store, { detail: true });
  check("reopened: it leaves safe to ignore and is owed again", !snap.obligations.done.some((r) => r.id === stale.id) && snap.obligations.rows.some((r) => r.id === stale.id && r.status === "reopened") && !snap.desk.done.some((r) => r.obligation === stale.id));
  const anon = await centerSnapshot(store, {});
  check("without the owner's session: counts only, no title, request or evidence anywhere", !/plain path|price|curl|Checked:/i.test(JSON.stringify({ ...anon, machine: 0, notConnected: 0 })) && anon.obligations.rows === undefined && anon.desk.rows === undefined && anon.obligations.owed === snap.obligations.owed);
  const late = await centerSnapshot(store, { detail: true, now: Date.now() + 4 * 86400000 });
  check("a claim unverified for more than 3 days is under Needs you", late.obligations.overdue >= 1 && late.needs.some((n) => n.kind === "obligation") && snap.obligations.overdue === 0);
  const edge = (await O.obligationList(store, { status: "claimed_done" }))[0];
  const first = O.unverifiedSince(edge), H = 3600000;
  const at = async (ms) => (await centerSnapshot(store, { detail: true, now: ms })).obligations.rows.find((r) => r.id === edge.id).overdue;
  check("the 72 hour line: not due one second before, due exactly at it and after", (await at(first + 72 * H - 1000)) === false && (await at(first + 72 * H)) === true && (await at(first + 72 * H + 1000)) === true);
  const lost = await open("verifier that is not connected");
  await O.obligationClaim(store, ME, { id: lost.id, ...CLAIM, verifier: "nobody-here" });
  const strand = await centerSnapshot(store, { detail: true });
  check("a claim whose verifier has never touched the desk is under Needs you at once", strand.needs.some((n) => n.id === lost.id && /nobody can check/.test(n.text)) && (await centerSnapshot(store, {})).needs.some((n) => /no reviewer/.test(n.text)));
  check("missed wake: the review is still in the verifier's feed whenever it next looks", (await deskFeed(store, "astra")).filter((i) => /^Verify:/.test(i.title) && i.status === "open").length >= 1);
  const down = await centerSnapshot({ isAvailable: () => false, queryFirst: async () => [], queryExec: async () => {} }, { detail: true });
  check("the database down: every record source says not read, none says zero, and Needs you says so", !down.desk.ok && !down.obligations.ok && !down.approvals.ok && down.machine.ok && down.needs.filter((n) => /could not be read/.test(n.text)).length >= 3 && !("open" in down.desk));

  // 7. The two writes of an agreement, in the order that cannot leave a false one.
  const mkClaim = async (t) => { const x = await open(t); const cl = await O.obligationClaim(store, ME, { id: x.id, ...CLAIM }); return { id: x.id, review: cl.review.id, claim: cl.obligation.claim_id }; };
  const agree = { verdict: "agree", body: "Checked it myself.", evidence: GOOD };
  let w = await mkClaim("interrupted between the writes");
  check("interrupted after the obligation write: the caller is told it failed", /boom/.test(await why(O.deskReplyLinked(store, ASTRA, { id: w.review, ...agree }, { between: () => { throw new Error("boom"); } }))));
  let ob2 = await read(w.id), rv2 = await deskRead(store, { id: w.review });
  check("then: no false agreement (the obligation IS verified), and the review is not lost (still open in the inbox)", ob2.status === "verified" && rv2.status === "open" && (await deskFeed(store, "astra")).some((i) => i.id === w.review), `obligation ${ob2.status}, review ${rv2.status}`);
  const retry = await O.deskReplyLinked(store, ASTRA, { id: w.review, ...agree });
  ob2 = await read(w.id);
  check("the retry finishes the desk write, with one verified entry in the history", retry.item.status === "agreed" && retry.done.outcome === "verified" && ob2.history.filter((h) => h.what === "verified").length === 1);
  w = await mkClaim("lost update");
  await O.obligationReopen(store, CODEX, { id: w.id, evidence: "It regressed before the answer landed." });
  const stalePlan = { id: w.review, ...agree };
  check("the conditional write loses: the agreement is refused and the desk does not say agreed", /not recorded/.test(await why(O.deskReplyLinked(store, ASTRA, stalePlan))) && (await deskRead(store, { id: w.review })).status !== "agreed" && (await read(w.id)).status === "reopened");
  w = await mkClaim("lost update in the gap");
  // The reopen lands after every check and before the obligation's own write: the statement decides.
  const realFirst = store.queryExec.bind(store); let fired = false;
  store.queryExec = async (sql, b) => { if (!fired && /SET status = 'verified'/.test(sql)) { fired = true; await realFirst(`UPDATE ${w.id} SET status = 'reopened', claim_id = NONE, history += $e`, { e: { what: "reopened", by: "codex", at: new Date().toISOString(), event_id: "race" } }); } return realFirst(sql, b); };
  const lostMsg = await why(O.deskReplyLinked(store, ASTRA, { id: w.review, ...agree }));
  store.queryExec = realFirst;
  check("a reopen inside the gap: nothing verified, nothing agreed, and the reviewer is told to read again", /changed while you were answering/.test(lostMsg) && (await read(w.id)).status === "reopened" && (await deskRead(store, { id: w.review })).status === "open", lostMsg);
  w = await mkClaim("changes interrupted");
  await why(O.deskReplyLinked(store, ASTRA, { id: w.review, verdict: "changes", body: "The second page is still wrong." }, { between: () => { throw new Error("boom"); } }));
  check("changes interrupted between its writes: the review is open and the claim pending, both true", (await deskRead(store, { id: w.review })).status === "open" && (await read(w.id)).status === "claimed_done");
  check("an ordinary reply on an ordinary item is untouched", (await O.deskReplyLinked(store, ASTRA, { id: (await deskFeed(store, "astra")).find((i) => !/^Verify:/.test(i.title))?.id ?? w.review, verdict: "info", body: "Seen." })).done === null);

  // 8. Eligible now, not once: a reviewer that was active and holds no key any more.
  const had = await mkClaim("reviewer lost its access");
  const withKey = await centerSnapshot(store, { detail: true, keyAgents: ["astra"] });
  const noKey = await centerSnapshot(store, { detail: true, keyAgents: [] });
  check("a reviewer with past activity and a current key is eligible", !withKey.needs.some((n) => n.id === had.id));
  check("the same reviewer with past activity and NO current key: under Needs you at once", noKey.needs.some((n) => n.id === had.id && /cannot read its review now/.test(n.text)) && (await centerSnapshot(store, { keyAgents: [] })).needs.some((n) => /no reviewer/.test(n.text)));

  // 9. Told and silent: a wake-up went out to an outside agent and it made no call afterwards.
  const quiet = await deskPost(store, ME, { kind: "question", to: "astra", title: "told and silent", body: "Is anybody there? This one is for the wake-up check." });
  await store.queryExec(`CREATE key_access CONTENT { key: 'astra-desk', agent: 'astra', tool: 'event', action: 'deliver', target: $t, outcome: 'allowed', at: time::now() }`, { t: quiet.id });
  const soon = await centerSnapshot(store, { detail: true, now: Date.now() + 9 * 60000 });
  const later = await centerSnapshot(store, { detail: true, now: Date.now() + 11 * 60000 });
  check("a wake-up sent nine minutes ago is not yet a problem", !soon.needs.some((n) => /was sent a wake-up/.test(n.text)));
  check("sent eleven minutes ago with no call since: under Needs you, by name, also without the owner's session", later.needs.some((n) => /astra was sent a wake-up/.test(n.text) && /told and silent|desk items/.test(n.text)) && (await centerSnapshot(store, { now: Date.now() + 11 * 60000 })).needs.some((n) => /astra was sent a wake-up 11 minutes ago and has not answered: no desk activity seen since/.test(n.text)));
  // 9b. A note asks for no answer, so silence after it is not a problem.
  const wake = (snap) => JSON.stringify(snap.needs.filter((n) => /was sent a wake-up/.test(n.text)).map((n) => n.text.replace(/\d+ minutes/g, "N minutes")));
  const fyi = await deskPost(store, ME, { kind: "note", to: "astra", title: "for your information only", body: "A correction. No answer is needed for this one." });
  await store.queryExec(`CREATE key_access CONTENT { key: 'astra-desk', agent: 'astra', tool: 'event', action: 'deliver', target: $t, outcome: 'allowed', at: time::now() }`, { t: fyi.id });
  const afterNote = await centerSnapshot(store, { detail: true, now: Date.now() + 11 * 60000 });
  check("a note that was delivered and not answered adds nothing under Needs you", wake(afterNote) === wake(later) && !afterNote.needs.some((n) => n.id === fyi.id));
  await new Promise((r) => setTimeout(r, 1100));
  await store.queryExec(`CREATE key_access CONTENT { key: 'astra-desk', agent: 'astra', tool: 'desk', action: 'read', target: $t, outcome: 'allowed', at: time::now() }`, { t: quiet.id });
  const readOnly = await centerSnapshot(store, { detail: true, now: Date.now() + 11 * 60000 });
  check("a read is not an answer: after the agent only read, it is still shown, and says it looked and wrote nothing", readOnly.needs.some((n) => /astra was sent a wake-up/.test(n.text) && /it looked at the desk and wrote nothing/.test(n.text)));
  await deskReply(store, ASTRA, { id: quiet.id, verdict: "info", body: "Here. Answering the wake-up check." });
  const waitingCount = (snap) => { const n = snap.needs.find((x) => /astra was sent a wake-up/.test(x.text)); return !n ? 0 : Number((n.text.match(/for (\d+) desk items/) ?? [0, 1])[1]); };
  const afterAnswer = await centerSnapshot(store, { detail: true, now: Date.now() + 11 * 60000 });
  check("once the agent writes its answer, that item is no longer counted", waitingCount(afterAnswer) === waitingCount(readOnly) - 1 && !afterAnswer.needs.some((n) => /"told and silent"/.test(n.text)));

  const gdir = join(dir, "gw"); mkdirSync(gdir);
  const stops = [];
  const call = async (m, p) => {
    if (m === "center.snapshot") return { ok: true, version: "probe", snapshot: await centerSnapshot(store, { detail: p.detail === true }) };
    if (m === "owner.page") return p.args.op === "open" ? (p.args.passphrase === "the right passphrase" ? { ok: true } : { ok: false, error: "That is not the owner's passphrase." }) : { ok: false, error: "no" };
    if (m === "wake.stop") { stops.push(p.stopped); return { ok: true }; }
    return { ok: false };
  };
  const server = await new Promise((r) => { const sv = buildApp({ auth: new GatewayAuth(gdir), call, issuer: new URL("http://127.0.0.1"), port: 0, dir: gdir }).listen(0, "127.0.0.1", () => r(sv)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = async (path, headers = {}) => { const r = await fetch(base + path, { headers }); return { status: r.status, body: await r.text() }; };
  const post = async (path, data, headers = {}) => (await fetch(base + path, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...headers }, body: new URLSearchParams(data) })).json();
  const pageOut = await get("/center");
  check("the page is served, holds no record, and has no dash characters", pageOut.status === 200 && !/plain path|obligation:[a-z0-9]{6}/.test(pageOut.body) && !DASHES.test(pageOut.body));
  let data = JSON.parse((await get("/center/data")).body);
  check("data without a session: counts only", data.detail === false && data.obligations.rows === undefined && data.local.wakeLog === undefined && data.local.notLive === undefined);
  check("a forged session gets counts only", JSON.parse((await get("/center/data", { "x-center-session": "forged" })).body).detail === false);
  check("a request that came through a proxy is answered as if the page were not there", (await get("/center/data", { "x-forwarded-for": "203.0.113.9" })).status === 404 && (await get("/center", { "x-forwarded-for": "203.0.113.9" })).status === 404);
  check("a wrong passphrase opens nothing", (await post("/center/open", { passphrase: "wrong" })).ok === false);
  check("controls without a session change nothing", (await post("/center/wake", { to: "stop" })).ok === false && (await post("/center/decide", { id: "owner_approval:x", decision: "approve" })).ok === false && stops.length === 0);
  const opened = await post("/center/open", { passphrase: "the right passphrase" });
  data = JSON.parse((await get("/center/data", { "x-center-session": opened.s })).body);
  check("with the owner's session: the details", opened.ok === true && data.detail === true && data.obligations.rows.length > 0);
  check("the stop control works with the session and reaches the switch", (await post("/center/wake", { to: "stop" }, { "x-center-session": opened.s })).ok === true && stops.join() === "true");
  await post("/center/close", {}, { "x-center-session": opened.s });
  check("after Lock the same session reads counts only", JSON.parse((await get("/center/data", { "x-center-session": opened.s })).body).detail === false);
  server.close();
} catch (e) {
  check("the probe ran to the end", false, e?.stack ?? e);
} finally {
  db.kill(); rmSync(dir, { recursive: true, force: true });
}
console.log(failed ? `\n${failed} FAILED` : "\nALL PASS");
process.exit(failed ? 1 : 0);
