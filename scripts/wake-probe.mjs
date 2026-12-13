#!/usr/bin/env node
// Runs the waker's write path and its races against a throwaway database (surrealkv, in a
// temporary folder, its own port): the real store class, the real desk code, the real feed,
// the real check, the real one-statement unattended reply, and the real Waker class with a
// stand-in worker that pauses where a real one would be thinking. No Claude Code session is
// started and nothing here touches the owner's memory or desk.
//   npm run build && node scripts/wake-probe.mjs
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const at = (p) => import(join(root, "dist", p));
const { SurrealStore } = await at("engine/surreal.js");
const { deskPost, deskReply, deskRead, deskClose, deskFeedLocal, deskReplyUnattended } = await at("engine/desk.js");
const { replyNotWanted, pendingRequests, wakeState, wakeSetStopped, wakeStateSynced, wakeCheck } = await at("engine/wake-check.js");
const { Waker, wakeLog, wakeWaiting } = await at("gateway/wake.js");
const { UNATTENDED_MARK } = await at("shared/unattended.js");

const BIN = process.env.SURREAL_BIN || join(homedir(), ".sould/cache/surreal-3.1.4/surreal");
if (!existsSync(BIN)) { console.error(`no surreal binary at ${BIN} (set SURREAL_BIN)`); process.exit(2); }
const DBPORT = 19795;
const dir = mkdtempSync(join(tmpdir(), "sould-wake-probe-"));
const db = spawn(BIN, ["start", `surrealkv:${join(dir, "data")}`, "--bind", `127.0.0.1:${DBPORT}`, "--user", "probe", "--pass", "probe", "--log", "error"], { stdio: "ignore" });
let failed = 0;
const check = (name, ok, detail = "") => { console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  (" + String(detail).slice(0, 170) + ")" : ""}`); if (!ok) failed++; };
const ME = { agent: "claude-code" }, ASTRA = { agent: "astra" };
const why = async (p) => { try { await p; return ""; } catch (e) { return String(e.message); } };

try {
  for (let i = 0; i < 50; i++) { try { if ((await fetch(`http://127.0.0.1:${DBPORT}/health`)).ok) break; } catch { /* not up yet */ } await new Promise((r) => setTimeout(r, 200)); }
  const store = new SurrealStore({ url: `ws://127.0.0.1:${DBPORT}/rpc`, httpUrl: `http://127.0.0.1:${DBPORT}`, user: "probe", pass: "probe", ns: "probe", db: "probe" }, { skipSupervisorRegister: true });
  await store.initialize();
  const feedOf = async (id) => (await deskFeedLocal(store, "claude-code")).find((i) => i.id === id);
  /** A fresh item I wrote for Astra, with Astra's reply on it: request 1. */
  const thread = async (title, kind = "question") => {
    const it = await deskPost(store, ME, { kind, to: "astra", title, body: "A question for the other agent." });
    await deskReply(store, ASTRA, { id: it.id, body: "Here is my request, number one." });
    return it.id;
  };
  /** What the relay notes before a read (the daemon's wake.check): the thread's length and the stop generation. */
  const seenOf = async (id) => ({ revision: (await feedOf(id)).replies, generation: (await wakeState(store)).generation });
  /** What the daemon's wake.reply does: take the stop file in, the check, then the one-statement write. */
  const wakeReply = async (id, request, seen, body, opts = {}) => {
    const st = await wakeStateSynced(store, opts.stopFile === true);
    const no = replyNotWanted("claude-code", await feedOf(id), request, st.stopped);
    if (no) throw new Error(no);
    return deskReplyUnattended(store, ME, { id, body, request, revision: seen.revision, generation: seen.generation, needsAttended: opts.needsAttended });
  };
  /** The statement alone, as a worker that already passed every check would reach it. */
  const rawWrite = (id, request, seen, body) => deskReplyUnattended(store, ME, { id, body, request, revision: seen.revision, generation: seen.generation });

  // 1. The plain case, and what is stored with it.
  let seen, item;
  let id = await thread("plain");
  let f = await feedOf(id);
  check("the feed gives who wrote each reply, without text", f.replyAuthors.join() === "astra" && !("body" in f) && pendingRequests("claude-code", [f])[0]?.request === 1);
  await wakeReply(id, 1, await seenOf(id), "An answer from the thread alone.");
  item = await deskRead(store, { id });
  let r = item.replies[1];
  check("an unattended reply lands, stamped by the daemon, marked, as information", r.unattended === true && r.request === 1 && r.verdict === "info" && r.body.startsWith(UNATTENDED_MARK) && !r.needs_attended, JSON.stringify({ u: r.unattended, q: r.request, v: r.verdict }));
  f = await feedOf(id);
  check("the feed reports it as unattended and nothing is pending", f.unattendedReplies.join() === "2" && pendingRequests("claude-code", [f]).length === 0);
  check("a second unattended reply to the same request is refused", /already answered/.test(await why(wakeReply(id, 1, await seenOf(id), "Again."))));
  check("and the one-statement guard alone refuses it too (same request, right revision)", /not sent/.test(await why(rawWrite(id, 1, await seenOf(id), "Again."))) && (await deskRead(store, { id })).replies.length === 2);

  // 2. A typed first line is not a stamp.
  id = await thread("typed mark");
  await deskReply(store, ME, { id, body: `${UNATTENDED_MARK}\nI typed this line myself in an attended session.` });
  f = await feedOf(id);
  check("a reply that only types the mark is not counted as unattended", f.unattendedReplies.length === 0);

  // 3. The races: the worker has checked and read (revision noted), then something else commits first.
  id = await thread("attended answer first");
  f = await feedOf(id); seen = await seenOf(id);
  await deskReply(store, ME, { id, body: "The attended session answered while the worker was thinking." });
  check("stale worker loses to an attended answer (check passes on old data, write refuses)", /not sent/.test(await why(rawWrite(id, 1, seen, "Stale."))));
  check("and nothing of the stale worker was written", (await deskRead(store, { id })).replies.length === 2);

  id = await thread("new request first");
  f = await feedOf(id); seen = await seenOf(id);
  await deskReply(store, ASTRA, { id, body: "A second request, arriving while the worker was thinking." });
  check("stale worker loses to a newer request it has not read", /not sent/.test(await why(rawWrite(id, 1, seen, "Answers only the first."))) && (await deskRead(store, { id })).replies.length === 2);

  id = await thread("closed first");
  f = await feedOf(id); seen = await seenOf(id);
  await deskClose(store, ME, { id, resolution: "Closed while the worker was thinking." });
  check("stale worker loses to a close", /not sent/.test(await why(rawWrite(id, 1, seen, "Stale."))) && (await deskRead(store, { id })).replies.length === 1);

  id = await thread("agreed first", "review");
  f = await feedOf(id); seen = await seenOf(id);
  await deskReply(store, ASTRA, { id, verdict: "agree", body: "Agreed after my own check.", evidence: "I counted it myself: 4." });
  check("stale worker loses to an agreement", /not sent/.test(await why(rawWrite(id, 1, seen, "Stale."))));
  check("an agreed item is refused at the check as well", /agreed/.test(await why(wakeReply(id, 1, await seenOf(id), "Late."))));

  // Stop. The worker has passed the daemon's last stop check; then the stop is committed; then the writer is released.
  id = await thread("stop after the last check");
  seen = await seenOf(id);
  check("before the stop, the check lets this worker through", replyNotWanted("claude-code", await feedOf(id), 1, (await wakeState(store)).stopped) === null);
  await wakeSetStopped(store, true);
  check("check, stop, write: the statement refuses, nothing is written", /not sent/.test(await why(rawWrite(id, 1, seen, "Stale."))) && (await deskRead(store, { id })).replies.length === 1);
  await wakeSetStopped(store, false);
  check("check, stop, resume, write: the old worker is still refused (its generation is gone)", /not sent/.test(await why(rawWrite(id, 1, seen, "Stale."))) && (await deskRead(store, { id })).replies.length === 1, `generation then ${seen.generation}, now ${(await wakeState(store)).generation}`);
  check("and the request is still there to be answered", pendingRequests("claude-code", [await feedOf(id)])[0]?.request === 1);
  await wakeReply(id, 1, await seenOf(id), "A fresh worker, after the resume.");
  check("a worker started after the resume can answer it", (await deskRead(store, { id })).replies[1]?.unattended === true);

  // The generation is bound when the session is reserved, not when it first reads.
  id = await thread("launched, then stop and resume before its first read");
  let bound = (await wakeState(store)).generation;           // what the gateway hands the session at reservation
  await wakeSetStopped(store, true); await wakeSetStopped(store, false);
  let c = await wakeCheck(store, "claude-code", id, 1, bound, false);   // the old session's first read
  check("launched at one generation, stop and resume, first read: the read is refused and no number is handed back", c.ok === false && /stopped or resumed/.test(c.error) && !("generation" in c), JSON.stringify(c));
  check("and its write with the bound generation is refused", /not sent/.test(await why(rawWrite(id, 1, { revision: 1, generation: bound }, "Old worker."))) && (await deskRead(store, { id })).replies.length === 1);

  id = await thread("read, then stop and resume, then reread");
  bound = (await wakeState(store)).generation;
  c = await wakeCheck(store, "claude-code", id, 1, bound, false);
  check("first read at the bound generation is allowed", c.ok === true && c.revision === 1);
  await wakeSetStopped(store, true); await wakeSetStopped(store, false);
  const again = await wakeCheck(store, "claude-code", id, 1, bound, false);
  check("read, stop and resume, reread: the reread is refused, nothing is refreshed", again.ok === false && /stopped or resumed/.test(again.error));
  check("and the old worker's write is refused", /not sent/.test(await why(rawWrite(id, 1, { revision: c.revision, generation: bound }, "Old worker."))) && (await deskRead(store, { id })).replies.length === 1);
  check("the request is still pending", pendingRequests("claude-code", [await feedOf(id)])[0]?.request === 1);
  const fresh2 = (await wakeState(store)).generation;
  const c2 = await wakeCheck(store, "claude-code", id, 1, fresh2, false);
  await rawWrite(id, 1, { revision: c2.revision, generation: fresh2 }, "A fresh worker, reserved after the resume.");
  item = await deskRead(store, { id });
  check("one answer, from a worker reserved after the resume", item.replies.length === 2 && item.replies.filter((x) => x.unattended).length === 1, `generations: old ${bound}, fresh ${fresh2}`);

  id = await thread("stop file not yet seen");
  seen = await seenOf(id);
  check("a stop file the row has not seen is committed by the reply path itself, and the reply refused", /stopped/.test(await why(wakeReply(id, 1, seen, "Stale.", { stopFile: true }))) && (await wakeState(store)).stopped === true && (await deskRead(store, { id })).replies.length === 1);
  await wakeSetStopped(store, false);

  // 4. Two workers with the same check result write at once: one lands.
  id = await thread("two writers");
  f = await feedOf(id); seen = await seenOf(id);
  const both = await Promise.allSettled([
    rawWrite(id, 1, seen, "Worker one."),
    rawWrite(id, 1, seen, "Worker two."),
  ]);
  item = await deskRead(store, { id });
  check("two simultaneous unattended writes: exactly one reply stands", item.replies.length === 2 && item.replies.filter((x) => x.unattended).length === 1, `${both.map((b) => b.status).join(",")}; replies ${item.replies.length}`);
  check("and at least one writer was told it lost", both.some((b) => b.status === "rejected"));

  // 5. A deferral is stored with the reply.
  id = await thread("deferral");
  f = await feedOf(id);
  await wakeReply(id, 1, await seenOf(id), "This needs the repository. An attended session has to run the tests.", { needsAttended: true });
  f = await feedOf(id);
  check("a deferral is stored as one, with the request it leaves open", JSON.stringify(f.deferred) === JSON.stringify([{ reply: 2, request: 1 }]) && (await deskRead(store, { id })).replies[1].needs_attended === true);

  // 6. A long thread: the request at the end is still seen, and still readable.
  const long = await deskPost(store, ME, { kind: "question", to: "astra", title: "long thread", body: "The start of a long thread between two agents." });
  for (let n = 0; n < 7; n++) await deskReply(store, n % 2 ? ME : ASTRA, { id: long.id, body: `filler ${n} ` + "x".repeat(5200) });
  await deskReply(store, ASTRA, { id: long.id, body: "FINAL-REQUEST-9917: what is two plus two?" });
  f = await feedOf(long.id);
  item = await deskRead(store, { id: long.id });
  const size = item.replies.reduce((a, x) => a + x.body.length, 0);
  check("a 30k+ thread: the final request is the pending one", size > 30000 && pendingRequests("claude-code", [f])[0]?.request === 8, `${size} characters, ${f.replies} replies`);
  check("and the read still ends with it", item.replies[7].body.startsWith("FINAL-REQUEST-9917"));
  await wakeReply(long.id, 8, await seenOf(long.id), "Four.");
  check("and it can be answered", (await deskRead(store, { id: long.id })).replies[8]?.request === 8);

  // 7. The real Waker over the real feed, with a stand-in worker that does what the relay does.
  const gw = join(dir, "gateway");
  let launches = 0, hook = async () => {};
  const worker = async (_prompt, _limit, pin) => {
    launches++;
    const ck = await wakeCheck(store, "claude-code", pin.item, pin.request, pin.generation, existsSync(join(gw, "wake-stop"))); // the relay's wake.check before the read
    if (!ck.ok) return { code: 0, seconds: 0, timedOut: false, output: "" };
    const mine = { revision: ck.revision, generation: pin.generation };
    await hook(pin);                                           // the worker is thinking
    try { await wakeReply(pin.item, pin.request, mine, "An unattended answer.", { stopFile: existsSync(join(gw, "wake-stop")) }); } catch { /* refused: it writes nothing */ }
    return { code: 0, seconds: 1, timedOut: false, output: "" };
  };
  const halted = async () => wakeStateSynced(store, existsSync(join(gw, "wake-stop")));
  const waker = () => new Waker(gw, "claude-code", { feed: (a) => deskFeedLocal(store, a), run: worker, stopped: halted });
  // Each scenario below gets a fresh hour, so the hourly ceiling (tested by itself at the end) does not decide it.
  const { readFileSync } = await import("node:fs");
  const newHour = () => { const p = join(gw, "wake.json"); const j = JSON.parse(readFileSync(p, "utf8")); j.times = []; writeFileSync(p, JSON.stringify(j)); };
  const a = waker(), b = waker();
  check("switch-on takes the desk as it stands as seen", (await a.tick()) === "off-baseline" && launches === 0);

  id = await thread("two pollers");
  const t = await Promise.all([a.tick(), b.tick()]);
  check("two pollers, one request: one launch, one answer", launches === 1 && (await deskRead(store, { id })).replies.filter((x) => x.unattended).length === 1, `${t.join(",")}; launches ${launches}`);

  newHour(); launches = 0; id = await thread("attended answer during the session");
  hook = async (pin) => { await deskReply(store, ME, { id: pin.item, body: "Attended answer, written while the worker was thinking." }); };
  await a.tick();
  item = await deskRead(store, { id });
  check("an attended answer during the session: one launch, no unattended write", launches === 1 && item.replies.length === 2 && !item.replies.some((x) => x.unattended));
  check("and the record says it was answered", wakeLog(gw).some((l) => l.includes("end") && l.includes(id.slice(10)) && l.endsWith("answered")));

  newHour(); launches = 0; id = await thread("stop during the session");
  hook = async () => { writeFileSync(join(gw, "wake-stop"), ""); };
  await a.tick();
  check("a stop during the session: no write, and it is left for an attended session", (await deskRead(store, { id })).replies.length === 1 && wakeWaiting(gw).some((w) => w.item === id));
  check("while stopped nothing more is started", (await a.tick()) === "stopped");
  rmSync(join(gw, "wake-stop")); await wakeSetStopped(store, false);

  newHour(); launches = 0; id = await thread("request during the session");
  hook = async (pin) => { await deskReply(store, ASTRA, { id: pin.item, body: "One more thing, while you were writing." }); };
  await a.tick();
  check("a request during the session: the stale answer is not written", (await deskRead(store, { id })).replies.length === 2);
  hook = async () => {};
  await a.tick();
  item = await deskRead(store, { id });
  check("the newer request then gets its own session and its own answer; the first stays listed for an attended session", launches === 2 && item.replies.length === 3 && item.replies[2].request === 2 && wakeWaiting(gw).some((w) => w.item === id && w.request === 1), `launches ${launches}, replies ${item.replies.length}`);

  newHour(); launches = 0; id = await thread("restart after the reply");
  await a.tick();
  const fresh = waker();
  await fresh.tick(); await fresh.tick();
  check("a restart after the reply was committed starts nothing more", launches === 1 && (await deskRead(store, { id })).replies.filter((x) => x.unattended).length === 1);

  // Two pollers, DIFFERENT items, one place left in the hour. Both have seen room; one may go.
  { const p = join(gw, "wake.json"); const j = JSON.parse(readFileSync(p, "utf8")); const t = Date.now(); j.times = [t - 3000, t - 2000, t - 1000]; writeFileSync(p, JSON.stringify(j)); }
  launches = 0;
  const one = await thread("quota one"), two = await thread("quota two");
  let letGo; hook = () => new Promise((r) => { letGo = r; });
  const pa = a.tick();                       // a reserves and its worker pauses
  await new Promise((r) => setTimeout(r, 300));
  const whileRunning = await b.tick();       // b, with its own eligible item, is past its own look at the desk
  hook = async () => {}; letGo(); await pa;
  const afterwards = await b.tick();
  const restarted = waker();
  const afterRestart = await restarted.tick();
  const j4 = JSON.parse(readFileSync(join(gw, "wake.json"), "utf8"));
  check("two pollers, different items, three launches already this hour: one launch in total", launches === 1, `b while a ran: ${whileRunning}; b afterwards: ${afterwards}; after restart: ${afterRestart}`);
  check("the other request waits, and the record names it", [afterwards, afterRestart].every((o) => o === "ceiling") && wakeLog(gw).some((l) => l.includes("sessions already started this hour") && (l.includes(one.slice(10)) || l.includes(two.slice(10)))));
  check("four launches are on record for the hour after the restart", j4.times.length === 4, `times ${j4.times.length}`);

  // Kill the gateway after the reply is committed and before its end line is written. A real process, a real kill.
  newHour(); hook = async () => {};
  await a.tick();                            // the request left waiting by the quota case is answered first
  newHour(); launches = 0;
  id = await thread("gateway killed after commit");
  const childSrc = `
    const at = (p) => import(${JSON.stringify(join(root, "dist"))} + "/" + p);
    const { SurrealStore } = await at("engine/surreal.js");
    const { deskFeedLocal, deskReplyUnattended } = await at("engine/desk.js");
    const { wakeState } = await at("engine/wake-check.js");
    const { Waker } = await at("gateway/wake.js");
    const store = new SurrealStore({ url: "ws://127.0.0.1:${DBPORT}/rpc", httpUrl: "http://127.0.0.1:${DBPORT}", user: "probe", pass: "probe", ns: "probe", db: "probe" }, { skipSupervisorRegister: true });
    await store.initialize();
    const w = new Waker(${JSON.stringify(gw)}, "claude-code", { feed: (a) => deskFeedLocal(store, a), stopped: () => false, run: async (_p, _l, pin) => {
      const item = (await deskFeedLocal(store, "claude-code")).find((i) => i.id === pin.item);
      await deskReplyUnattended(store, { agent: "claude-code" }, { id: pin.item, body: "Committed just before the gateway died.", request: pin.request, revision: item.replies, generation: (await wakeState(store)).generation });
      process.kill(process.pid, "SIGKILL");
    } });
    await w.tick();`;
  writeFileSync(join(dir, "child.mjs"), childSrc);
  const died = await new Promise((r) => { const c = spawn(process.execPath, [join(dir, "child.mjs")], { stdio: "ignore" }); c.on("exit", (code, sig) => r(sig ?? code)); });
  const before = wakeLog(gw).filter((l) => l.includes(id.slice(10)));
  const k1 = waker(); await k1.tick(); await k1.tick();
  const lines = wakeLog(gw).filter((l) => l.includes(id.slice(10)));
  item = await deskRead(store, { id });
  check("the gateway process was killed after the commit, with a start line and no end line", died === "SIGKILL" && before.length === 1 && before[0].includes("start"), `exit ${died}; lines before: ${before.length}`);
  check("after the restart: one reply, no relaunch, and the record reconciled as answered", item.replies.filter((x) => x.unattended).length === 1 && launches === 0 && lines.some((l) => l.includes("recovered") && l.endsWith("answered")), lines.map((l) => l.slice(25)).join(" | "));

  // The hourly ceiling, by itself: the fifth request in an hour waits, and says so.
  newHour(); launches = 0;
  const five = [];
  for (let n = 0; n < 5; n++) five.push(await thread(`ceiling ${n}`));
  const outcomes = [];
  for (let n = 0; n < 6; n++) outcomes.push(await a.tick());
  check("five requests in an hour: four sessions, the fifth waits", launches === 4 && outcomes.filter((o) => o === "ran").length === 4 && outcomes.includes("ceiling"), outcomes.join(","));
  check("and the record says which one is waiting", wakeLog(gw).some((l) => l.includes("sessions already started this hour")));
} catch (e) {
  check("the probe ran to the end", false, e?.stack ?? e);
} finally {
  db.kill(); rmSync(dir, { recursive: true, force: true });
}
console.log(failed ? `\n${failed} FAILED` : "\nALL PASS");
process.exit(failed ? 1 : 0);
