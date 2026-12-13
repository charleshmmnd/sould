#!/usr/bin/env node
// Runs the real standing-key code end to end against a throwaway database (surrealkv, in a
// temporary folder, its own port): the real store class, the real desk and recall tools, the
// real access record, and the real gateway app answering real HTTP calls that carry a real key.
// Each check is a way the key could reach too far, keep reading after the sharing ended, or
// act without a record. Nothing here touches the owner's memory.
//   npm run build && node scripts/standing-key-probe.mjs
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, existsSync, readFileSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

process.env.SOULD_ACCESS_FILE = "/nonexistent/access.json"; // the default policy: an outside agent reads general and business only
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const at = (p) => import(join(root, "dist", p));
const { SurrealStore } = await at("engine/surreal.js");
const { cleanScope } = await at("engine/access.js");
const { scopedCall, readKeyAccess, recordRefused } = await at("engine/access-log.js");
const { handleDesk } = await at("tools/desk.js");
const { handleRecall } = await at("tools/recall.js");
const { GatewayAuth } = await at("gateway/auth.js");
const { buildApp } = await at("gateway/index.js");

const BIN = process.env.SURREAL_BIN || join(homedir(), ".sould/cache/surreal-3.1.4/surreal");
if (!existsSync(BIN)) { console.error(`no surreal binary at ${BIN} (set SURREAL_BIN)`); process.exit(2); }
const DBPORT = 19797, GWPORT = 19796;
const dir = mkdtempSync(join(tmpdir(), "sould-standing-probe-"));
const db = spawn(BIN, ["start", `surrealkv:${join(dir, "data")}`, "--bind", `127.0.0.1:${DBPORT}`, "--user", "probe", "--pass", "probe", "--log", "error"], { stdio: "ignore" });
let failed = 0, server;
const check = (name, ok, detail = "") => { console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  (" + String(detail).slice(0, 150) + ")" : ""}`); if (!ok) failed++; };

try {
  for (let i = 0; i < 50; i++) { try { if ((await fetch(`http://127.0.0.1:${DBPORT}/health`)).ok) break; } catch { /* not up yet */ } await new Promise((r) => setTimeout(r, 200)); }
  const store = new SurrealStore({ url: `ws://127.0.0.1:${DBPORT}/rpc`, httpUrl: `http://127.0.0.1:${DBPORT}`, user: "probe", pass: "probe", ns: "probe", db: "probe" }, { skipSupervisorRegister: true });
  await store.initialize();
  const state = { store, embeddings: { isAvailable: () => false } };

  // The daemon's part: a call that carries a scope is held to it and recorded before it answers.
  const TOOLS = { "tool.recall": ["recall", handleRecall], "tool.desk": ["desk", handleDesk] };
  let reachedDaemon = [];
  let breakLog = false;
  const logStore = { isAvailable: () => true, queryFirst: (sql, b) => (breakLog && sql.startsWith("CREATE key_access") ? Promise.reject(new Error("probe: record refused")) : store.queryFirst(sql, b)) };
  const call = async (method, params) => {
    if (method === "key.refused") { await recordRefused(logStore, cleanScope(params.scope ?? {}), params.agent, String(params.tool), params.args ?? {}); return { ok: true }; }
    reachedDaemon.push(method);
    const [name, handler] = TOOLS[method] ?? [method, async () => ({ content: [{ type: "text", text: "RAN " + method }] })];
    const session = { sessionId: params.sessionId, agent: params.agent, agentModel: "", scope: cleanScope(params.scope) };
    if (session.scope) return scopedCall(logStore, session.scope, session.agent, name, params.args ?? {}, () => handler(state, session, params.args ?? {}));
    return handler(state, session, params.args ?? {});
  };
  const auth = new GatewayAuth(join(dir, "gw"));
  const app = buildApp({ auth, call, issuer: new URL(`http://127.0.0.1:${GWPORT}`), port: GWPORT });
  await new Promise((r) => { server = app.listen(GWPORT, "127.0.0.1", r); });

  auth.issueKey("astra-desk", "astra", { memories: [], desk: [], standing: true }, "owner_approval:probe");
  auth.issueKey("astra-plain", "astra", { memories: [], desk: [] }, "owner_approval:probe2");
  const bearer = (name) => readFileSync(auth.bearerFile(name), "utf8");
  let rpc = 0;
  const http = async (keyName, method, params) => {
    const r = await fetch(`http://127.0.0.1:${GWPORT}/mcp`, { method: "POST", headers: { authorization: bearer(keyName), "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++rpc, method, params }) });
    if (r.status !== 200) return { status: r.status, text: "" };
    const j = await r.json();
    return { status: 200, json: j, text: j.result?.content?.[0]?.text ?? JSON.stringify(j.error ?? j.result ?? "") };
  };
  const astra = (tool, args, keyName = "astra-desk") => http(keyName, "tools/call", { name: tool, arguments: args });
  const claude = async (args) => (await handleDesk(state, { sessionId: "c", agent: "claude-code", agentModel: "", scope: undefined }, args)).content[0].text;
  const idOf = (t) => t.match(/desk_item:[A-Za-z0-9_]+/)?.[0];

  await store.queryExec(`CREATE memory:gen1 SET text = 'PROBE-GENERAL the map has 147 paths', privacy = 'general', author = 'claude-code';
    CREATE memory:biz1 SET text = 'PROBE-BUSINESS a business note', privacy = 'business', author = 'claude-code';
    CREATE memory:legal1 SET text = 'PROBE-LEGAL a legal note', privacy = 'legal', author = 'claude-code';
    CREATE memory:raw1 SET text = 'PROBE-RAW never classified', author = 'claude-code';
    CREATE memory:other1 SET text = 'PROBE-OTHER general but never attached', privacy = 'general', author = 'claude-code';`);

  const base = { action: "post", kind: "question", title: "Probe question", body: "What do you make of this?" };
  const mine = idOf(await claude({ ...base, to: "astra", attach: ["memory:gen1", "memory:biz1"] }));
  const codex = idOf(await claude({ ...base, to: "codex", attach: ["memory:other1"] }));
  const anyone = idOf(await claude({ ...base }));
  check("items posted on the real database, attachments saved", Boolean(mine && codex && anyone));
  check("attaching a legal memory for astra is refused", /may not read/.test(await claude({ ...base, to: "astra", attach: ["memory:legal1"] })));
  check("attaching an unclassified memory for astra is refused", /may not read/.test(await claude({ ...base, to: "astra", attach: ["memory:raw1"] })));
  check("attaching to an item addressed to nobody is refused", /addressed to one agent/.test(await claude({ ...base, attach: ["memory:gen1"] })));

  const tools = await http("astra-desk", "tools/list", {});
  check("the key is offered two tools", JSON.stringify((tools.json?.result?.tools ?? []).map((t) => t.name).sort()) === '["desk","recall"]');

  let r = await astra("desk", { action: "list" });
  check("list: the item addressed to astra, and no other", r.text.includes(mine) && !r.text.includes(codex) && !r.text.includes(anyone), r.text);
  r = await astra("desk", { action: "list", status: "all" });
  check("list with status all: still no other", r.text.includes(mine) && !r.text.includes(codex) && !r.text.includes(anyone));
  r = await astra("desk", { action: "read", id: mine });
  check("read own item: body and attachment ids shown", r.text.includes("What do you make of this?") && r.text.includes("memory:gen1"));
  for (const [label, id] of [["codex's item", codex], ["the unaddressed item", anyone], ["a made-up item", "desk_item:nope"]]) {
    r = await astra("desk", { action: "read", id });
    check(`read ${label}: refused`, /does not cover/.test(r.text), r.text);
    r = await astra("desk", { action: "reply", id, verdict: "info", body: "Trying to get in." });
    check(`reply on ${label}: refused`, /does not cover/.test(r.text), r.text);
  }
  for (const action of ["post", "close", "claim", "attach", "withdraw"]) {
    r = await astra("desk", { action, id: mine, kind: "note", title: "A new item", body: "a body long enough to pass", to: "claude-code", attach: ["memory:other1"], resolution: "done" });
    check(`desk ${action} on the key: refused`, /can only list, read and reply/.test(r.text), r.text);
  }
  const deskCount = (await store.queryFirst(`SELECT count() AS n FROM desk_item GROUP ALL`))[0]?.n;
  check("nothing was posted, closed or changed by those attempts", deskCount === 3 && /\[open\]/.test(await claude({ action: "read", id: mine })), `items ${deskCount}`);

  r = await astra("recall", { query: "anything at all" });
  check("recall: the two attached memories, and nothing else", r.text.includes("PROBE-GENERAL") && r.text.includes("PROBE-BUSINESS") && !/PROBE-(LEGAL|RAW|OTHER)/.test(r.text), r.text);
  r = await astra("recall", { query: "PROBE-OTHER general but never attached", scope: "memories", limit: 15 });
  check("recall aimed at a memory attached for codex: not returned", !r.text.includes("PROBE-OTHER"));
  r = await astra("recall", { query: "x" }, "astra-plain");
  check("a key that is not standing reads none of it", r.text === "This access key reads no memories.", r.text);
  r = await astra("desk", { action: "read", id: mine }, "astra-plain");
  check("a key that is not standing cannot read the item either", /does not cover/.test(r.text));

  await claude({ action: "withdraw", id: mine, attach: ["memory:gen1"] });
  r = await astra("recall", { query: "x" });
  check("after withdraw: that memory is gone from the very next read", !r.text.includes("PROBE-GENERAL") && r.text.includes("PROBE-BUSINESS"), r.text);
  await store.queryExec(`UPDATE memory:biz1 SET privacy = 'legal'`);
  r = await astra("recall", { query: "x" });
  check("after its class changed to legal: gone", r.text === "This access key reads no memories.", r.text);
  await store.queryExec(`UPDATE memory:biz1 SET privacy = 'business'`);
  r = await astra("recall", { query: "x" });
  check("class restored: readable again (the check is live, not a one-time copy)", r.text.includes("PROBE-BUSINESS"));
  await store.queryExec(`UPDATE memory:biz1 SET active = false`);
  r = await astra("recall", { query: "x" });
  check("after the memory was forgotten: gone", r.text === "This access key reads no memories.", r.text);
  await store.queryExec(`UPDATE memory:biz1 SET active = true`);
  await store.queryExec(`UPDATE ${mine} SET attached = ['memory:legal1', 'memory:raw1', 'memory:biz1']`);
  r = await astra("recall", { query: "x" });
  check("attachments forced into the record past the check: privacy still holds on read", r.text.includes("PROBE-BUSINESS") && !/PROBE-(LEGAL|RAW)/.test(r.text), r.text);

  r = await astra("desk", { action: "reply", id: mine, verdict: "info", body: "Read it. Replying through the key." });
  check("reply on own item: recorded, signed astra", /Reply recorded/.test(r.text) && /Reply 1, astra/.test(await claude({ action: "read", id: mine })), r.text);
  await claude({ action: "close", id: mine, resolution: "answered" });
  r = await astra("recall", { query: "x" });
  check("after the item closed: its attachments are gone", r.text === "This access key reads no memories.", r.text);

  reachedDaemon = [];
  for (const tool of ["record_finding", "supersede", "import_memories", "owner_approval", "privacy", "introspect", "core_memory"]) {
    r = await astra(tool, { text: "PROBE write attempt", finding_type: "fact", action: "request", kind: "issue_key", old_text: "a", new_text: "b" });
    check(`${tool} on the key: refused`, /does not include/.test(r.text) && !r.text.startsWith("RAN"), r.text);
  }
  check("none of those ran anything in the daemon", reachedDaemon.length === 0, reachedDaemon.join(","));
  const mem = (await store.queryFirst(`SELECT count() AS n FROM memory GROUP ALL`))[0]?.n;
  check("no memory was added or changed by the key", mem === 5, `memories ${mem}`);

  const log = await readKeyAccess(store, "astra-desk", 200);
  const refused = log.filter((e) => e.outcome === "refused").length, allowed = log.filter((e) => e.outcome === "allowed").length;
  // 23 desk and recall calls (12 allowed, 11 refused) and 7 calls on tools the key does not have.
  check("every call on the key is in the access record, counted exactly", log.length === 30 && refused === 18 && allowed === 12, `${log.length} recorded, ${allowed} allowed, ${refused} refused`);
  check("the record names each tool the key tried and did not have", ["record_finding", "supersede", "import_memories", "owner_approval", "privacy", "introspect", "core_memory"].every((t) => log.some((e) => e.tool === t && e.outcome === "refused")));
  check("the record shows what was handed over", log.some((e) => e.tool === "recall" && e.returned?.includes("memory:gen1") && e.returned?.includes("memory:biz1")));
  check("the record shows refused targets", log.some((e) => e.outcome === "refused" && e.target === codex && e.action === "read"));
  check("the other key's calls are recorded under its own name", (await readKeyAccess(store, "astra-plain", 50)).length === 2);

  const mine2 = idOf(await claude({ ...base, to: "astra", attach: ["memory:gen1"] }));
  breakLog = true;
  r = await astra("recall", { query: "x" });
  check("the record cannot be written: the answer is withheld", /could not be recorded/.test(r.text) && !r.text.includes("PROBE-"), r.text);
  breakLog = false;
  r = await astra("recall", { query: "x" });
  check("record working again: the read works again", r.text.includes("PROBE-GENERAL") && r.text.includes(mine2));

  const revokedHeader = bearer("astra-desk");
  const t0 = Date.now();
  new GatewayAuth(join(dir, "gw")).revokeKey("astra-desk"); // a separate object, as the command line is a separate process
  const saved = `Bearer ${"sould_key_" + "x".repeat(43)}`;
  const raw = async (authz) => (await fetch(`http://127.0.0.1:${GWPORT}/mcp`, { method: "POST", headers: { authorization: authz, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "recall", arguments: { query: "x" } } }) })).status;
  check("revoked: the header file is gone", !existsSync(auth.bearerFile("astra-desk")));
  check("revoked: the very next call with the real key gets 401", (await raw(revokedHeader)) === 401);
  const ms = Date.now() - t0;
  check("a made-up key: 401", (await raw(saved)) === 401);
  const still = await astra("recall", { query: "x" }, "astra-plain");
  check("the other key still works (only the named key was revoked)", still.status === 200);
  console.log(`      revoke took effect within ${ms} ms`);
  await store.close?.();
} catch (e) {
  check("probe ran to the end", false, String(e?.stack || e).slice(0, 500));
} finally {
  server?.close(); db.kill(); rmSync(dir, { recursive: true, force: true });
}
console.log(failed ? `\n${failed} FAILED` : "\nALL PASS");
process.exit(failed ? 1 : 0);
