#!/usr/bin/env node
// Runs the real owner-approval code (dist/engine/owner.js) through the real store class
// (dist/engine/surreal.js) against a throwaway database on its own port, on the same storage
// engine the real memory uses (surrealkv, in a temporary folder). ENGINE=memory runs it on the
// in-memory engine instead, where the race can fail from run to run: that engine let two agents
// spend one approval about 1 time in 100 (2026-12-12, SurrealDB 3.1.4).
// Proves what the unit tests' stand-in store cannot: the statements parse, ids come back
// usable, and two agents racing for one approval on two separate connections get one use.
//   npm run build && node scripts/owner-probe.mjs
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const { SurrealStore } = await import(join(root, "dist/engine/surreal.js"));
const O = await import(join(root, "dist/engine/owner.js"));

const BIN = process.env.SURREAL_BIN || join(homedir(), ".sould/cache/surreal-3.1.4/surreal");
if (!existsSync(BIN)) { console.error(`no surreal binary at ${BIN} (set SURREAL_BIN)`); process.exit(2); }
const PORT = 19798, ROUNDS = Number(process.env.ROUNDS || 500);
const dir = mkdtempSync(join(tmpdir(), "sould-owner-probe-"));
const ENGINE = process.env.ENGINE === "memory" ? "memory" : `surrealkv:${join(dir, "data")}`;
console.log(`engine: ${ENGINE.split(":")[0]}, ${ROUNDS} race rounds`);
const db = spawn(BIN, ["start", ENGINE, "--bind", `127.0.0.1:${PORT}`, "--user", "probe", "--pass", "probe", "--log", "error"], { stdio: "ignore" });
let failed = 0;
const check = (name, ok, detail = "") => { console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  (" + detail + ")" : ""}`); if (!ok) failed++; };
const refuses = async (name, p, re) => { try { await p; check(name, false, "it was allowed"); } catch (e) { check(name, re.test(String(e.message)), String(e.message).slice(0, 90)); } };

try {
  for (let i = 0; i < 50; i++) { try { if ((await fetch(`http://127.0.0.1:${PORT}/health`)).ok) break; } catch { /* not up yet */ } await new Promise((r) => setTimeout(r, 200)); }
  const cfg = { url: `ws://127.0.0.1:${PORT}/rpc`, httpUrl: `http://127.0.0.1:${PORT}`, user: "probe", pass: "probe", ns: "probe", db: "probe" };
  const one = new SurrealStore(cfg, { skipSupervisorRegister: true });
  const two = new SurrealStore(cfg, { skipSupervisorRegister: true });
  await one.initialize(); await two.initialize();
  check("both connections are up with the schema applied", one.isAvailable() && two.isAvailable());

  const PASS = "probe passphrase only";
  const key = new O.OwnerKey(dir); key.set(PASS);
  const text = "The snowman map has 146 paths, counted twice.";
  const grant = async (args) => { const a = await O.approvalRequest(one, "claude-code", args); return O.approvalDecide(one, key, { id: a.id, decision: "approve", passphrase: PASS }); };

  const asked = await O.approvalRequest(one, "claude-code", { kind: "confirm_memory", text, note: "probe" });
  check("a request is saved pending with an id the code can use", /^owner_approval:[a-zA-Z0-9_]+$/.test(asked.id) && asked.status === "pending", asked.id);
  check("the other connection reads the same request", (await O.approvalRead(two, asked.id)).shown.includes(text));
  check("it is listed as pending", (await O.approvalList(two, "pending")).some((a) => a.id === asked.id));
  await refuses("pending: not usable", O.approvalUse(two, "codex", asked.id, "confirm_memory", { text }), /still waiting/);
  await refuses("wrong passphrase: not approved", O.approvalDecide(one, key, { id: asked.id, decision: "approve", passphrase: "not the passphrase" }), /not the owner/);
  const g = await O.approvalDecide(one, key, { id: asked.id, decision: "approve", passphrase: PASS });
  check("the right passphrase approves it", g.status === "granted");
  await refuses("answered twice: refused", O.approvalDecide(one, key, { id: asked.id, decision: "deny", passphrase: PASS }), /already granted/);
  await refuses("other content: refused", O.approvalUse(two, "codex", asked.id, "confirm_memory", { text: text + " And publish everything." }), /different content/);
  const used = await O.approvalUse(two, "codex", asked.id, "confirm_memory", { text });
  check("the approved content: used, and the record says by whom", used.status === "used" && used.used_by === "codex");
  await refuses("second use: refused", O.approvalUse(one, "claude-code", asked.id, "confirm_memory", { text }), /already used/);
  const d = await O.approvalRequest(one, "codex", { kind: "privacy_apply", classes: ["legal"] });
  await O.approvalDecide(one, key, { id: d.id, decision: "deny", passphrase: PASS });
  await refuses("denied: refused", O.approvalUse(two, "codex", d.id, "privacy_apply", { classes: ["legal"] }), /denied/);

  // The race: one approval, two agents on two connections, fired together.
  let exactlyOne = 0, none = 0, both = 0; const odd = new Map();
  for (let i = 0; i < ROUNDS; i++) {
    const content = { text: `Race ${i}: one approval, two agents.` };
    const a = await grant({ kind: "confirm_memory", ...content });
    const out = await Promise.allSettled([
      O.approvalUse(one, "claude-code", a.id, "confirm_memory", content),
      O.approvalUse(two, "codex", a.id, "confirm_memory", content),
    ]);
    const won = out.filter((o) => o.status === "fulfilled").length;
    if (won === 1) exactlyOne++; else if (won === 0) none++; else both++;
    for (const o of out) if (o.status === "rejected" && !/already used/.test(String(o.reason?.message))) odd.set(String(o.reason?.message).slice(0, 100), (odd.get(String(o.reason?.message).slice(0, 100)) || 0) + 1);
    const after = await O.approvalRead(one, a.id);
    if (after.status !== "used" && won > 0) both += 1000;
  }
  check(`race, ${ROUNDS} rounds on two connections: never used twice`, both === 0, `once ${exactlyOne}, by nobody ${none}, twice ${both}`);
  check("race: the approval was never lost (somebody always got it)", none === 0, odd.size ? JSON.stringify([...odd]) : "");
  // Same race with eight at once on each of the two connections.
  const many = { text: "Sixteen agents, one approval." };
  const m = await grant({ kind: "confirm_memory", ...many });
  const crowd = await Promise.allSettled(Array.from({ length: 16 }, (_, i) => O.approvalUse(i % 2 ? one : two, `agent-${i}`, m.id, "confirm_memory", many)));
  check("sixteen at once: exactly one use", crowd.filter((o) => o.status === "fulfilled").length === 1, `${crowd.filter((o) => o.status === "fulfilled").length} succeeded`);
  await one.close?.(); await two.close?.();
} catch (e) {
  check("probe ran to the end", false, String(e?.stack || e).slice(0, 400));
} finally {
  db.kill(); rmSync(dir, { recursive: true, force: true });
}
console.log(failed ? `\n${failed} FAILED` : "\nALL PASS");
process.exit(failed ? 1 : 0);
