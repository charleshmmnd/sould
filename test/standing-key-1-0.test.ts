/**
 * Sould 1.0 standing access key: desk items addressed to its agent, and the memories attached
 * to them. Each test is a way the key could reach past that, keep reading after the sharing
 * ended, act without a record, or be widened without the owner.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, readFileSync, rmSync, statSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanScope, _resetAccessCache, type KeyScope } from "../src/engine/access.js";
import { deskShared, ATTACH_MAX } from "../src/engine/desk.js";
import { scopedRecall } from "../src/engine/tools/recall.js";
import { handleDesk } from "../src/tools/desk.js";
import { scopedCall, readKeyAccess, keyAccessLine, recordRefused, UNRECORDED } from "../src/engine/access-log.js";
import { OwnerKey, approvalRequest, approvalDecide, approvalRedeem } from "../src/engine/owner.js";
import { GatewayAuth } from "../src/gateway/auth.js";
import { forwardToolCall, type DaemonCall } from "../src/gateway/index.js";
import type { GlobalPluginState, SessionState } from "../src/engine/state.js";
import { FakeOwnerStore } from "./helpers/fake-owner-store.js";

type Row = Record<string, unknown>;

/** A small store that answers the desk, memory and access-record statements. */
class Store {
  desk = new Map<string, Row>();
  memory = new Map<string, Row>();
  log: Row[] = [];
  n = 0;
  failLog = false;
  isAvailable() { return true; }
  async queryFirst<T>(sql: string, b: Row = {}): Promise<T[]> {
    if (sql.startsWith("CREATE key_access")) {
      if (this.failLog) throw new Error("disk full");
      this.log.push({ ...(b.entry as Row), at: new Date(Date.UTC(2026, 11, 12, 0, 0, this.log.length)) });
      return [{ id: `key_access:${this.log.length}` } as T];
    }
    if (sql.includes("FROM key_access")) {
      const rows = this.log.filter((r) => !sql.includes("WHERE key = $key") || r.key === b.key);
      return [...rows].reverse() as T[];
    }
    if (sql.startsWith("CREATE desk_item")) {
      const id = `desk_item:t${++this.n}`;
      const row = { ...(b.record as Row), id, seq: this.n };
      this.desk.set(id, row);
      return [{ ...row } as T];
    }
    const one = sql.match(/^SELECT \* FROM (desk_item:\w+)$/);
    if (one) { const r = this.desk.get(one[1]!); return r ? [{ ...r } as T] : []; }
    const mem = sql.match(/^SELECT id, text, active(?:, privacy, author)? FROM (memory:\w+)$/);
    if (mem) { const r = this.memory.get(mem[1]!); return r ? [{ ...r, id: mem[1] } as T] : []; }
    const up = sql.match(/^UPDATE (desk_item:\w+) SET attached = \$next/);
    if (up) { const r = this.desk.get(up[1]!)!; r.attached = b.next; return [{ ...r } as T]; }
    if (sql.startsWith("SELECT * FROM desk_item WHERE")) {
      let rows = [...this.desk.values()];
      if (sql.includes("status != 'closed'")) rows = rows.filter((r) => r.status !== "closed");
      if (sql.includes("status = $status")) rows = rows.filter((r) => r.status === b.status);
      if (sql.includes("to = $agent")) rows = rows.filter((r) => r.to === b.agent);
      if (sql.includes("to = $addressed")) rows = rows.filter((r) => r.to === b.addressed);
      return rows.map((r) => ({ ...r })) as T[];
    }
    throw new Error("unexpected query: " + sql);
  }
  async queryExec(sql: string, b: Row = {}): Promise<void> {
    const m = sql.match(/^UPDATE (desk_item:\w+) SET /);
    if (!m) throw new Error("unexpected exec: " + sql);
    const r = this.desk.get(m[1]!)!;
    if (sql.includes("replies += $reply")) { (r.replies as unknown[]).push(b.reply); r.status = b.status; r.rounds = b.rounds; return; }
    if (!sql.includes("status = 'closed'")) throw new Error("unexpected exec: " + sql);
    r.status = "closed"; r.resolution = b.resolution;
  }
}

let db: Store;
const state = () => ({ store: db }) as unknown as GlobalPluginState;
const as = (agent: string, scope?: KeyScope) => ({ sessionId: "s", agent, scope }) as unknown as SessionState;
const STANDING: KeyScope = { memories: [], desk: [], standing: true, key: "astra-desk" };
const text = async (p: Promise<{ content: Array<{ text: string }> }>) => (await p).content[0]!.text;
const desk = (agent: string, args: Row, scope?: KeyScope) => text(handleDesk(state(), as(agent, scope), args));
const post = async (agent: string, args: Row) => {
  const t = await desk(agent, { action: "post", kind: "question", title: "A question", body: "What do you make of this?", ...args });
  const id = t.match(/desk_item:\w+/)?.[0];
  if (!id) throw new Error(t);
  return id;
};
const recall = (scope: KeyScope = STANDING, agent = "astra") => scopedRecall(db, scope.memories, scope.standing === true ? agent : undefined);
const ids = async (scope?: KeyScope, agent?: string) => ((await recall(scope, agent)).details as { ids?: string[] } | null)?.ids ?? [];

beforeEach(() => {
  db = new Store();
  _resetAccessCache(); process.env.SOULD_ACCESS_FILE = "/nonexistent/access.json";
  db.memory.set("memory:gen1", { text: "the map has 147 paths", privacy: "general", author: "claude-code" });
  db.memory.set("memory:biz1", { text: "a business note", privacy: "business", author: "claude-code" });
  db.memory.set("memory:legal1", { text: "a legal note", privacy: "legal", author: "claude-code" });
  db.memory.set("memory:raw1", { text: "never classified", author: "claude-code" });
  db.memory.set("memory:gone1", { text: "forgotten", privacy: "general", author: "claude-code", active: false });
  db.memory.set("memory:astra1", { text: "astra wrote this", privacy: "legal", author: "astra" });
});
afterEach(() => { delete process.env.SOULD_ACCESS_FILE; _resetAccessCache(); });

describe("what widens a key", () => {
  it("only the exact value true makes a key standing", () => {
    expect(cleanScope({ standing: true }).standing).toBe(true);
    for (const v of ["true", 1, "yes", {}, [], null]) expect(cleanScope({ standing: v })!.standing).toBeUndefined();
    expect(cleanScope("standing")!.standing).toBeUndefined();
  });
  it("a key name that is not a name is dropped", () => {
    expect(cleanScope({ key: "astra-desk" })!.key).toBe("astra-desk");
    expect(cleanScope({ key: "x; DELETE key_access" })!.key).toBeUndefined();
  });
});

describe("the owner approves a standing key knowingly", () => {
  const ask = { kind: "issue_key", name: "astra-desk", agent: "astra", standing: true };
  it("the request says in plain words what standing means and what it never includes", async () => {
    const a = await approvalRequest(new FakeOwnerStore(), "claude-code", ask);
    expect(a.shown).toContain("standing key");
    expect(a.shown).toContain('any desk item addressed to "astra"');
    expect(a.shown).toContain("privacy class");
    expect(a.shown).toContain("cannot post or close desk items, approve anything, deploy, spend, or save, change or replace any memory");
    expect(a.shown).toContain("Every call it makes is recorded");
  });
  it("a key approved without standing does not come back standing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sould-standing-"));
    try {
      const key = new OwnerKey(join(dir, "owner")); key.set("blue heron at low tide");
      const s = new FakeOwnerStore();
      const plain = await approvalRequest(s, "claude-code", { kind: "issue_key", name: "astra-one", agent: "astra", memories: ["memory:gen1"] });
      expect(plain.shown).not.toContain("standing");
      await approvalDecide(s, key, { id: plain.id, decision: "approve", passphrase: "blue heron at low tide" });
      expect((await approvalRedeem(s, "gateway", plain.id, "issue_key")).content.standing).toBeUndefined();
      const wide = await approvalRequest(s, "claude-code", ask);
      await approvalDecide(s, key, { id: wide.id, decision: "approve", passphrase: "blue heron at low tide" });
      expect((await approvalRedeem(s, "gateway", wide.id, "issue_key")).content.standing).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it("standing must be true or false, and a key with nothing on it is refused", async () => {
    const s = new FakeOwnerStore();
    await expect(approvalRequest(s, "claude-code", { ...ask, standing: "yes" })).rejects.toThrow(/true or false/);
    await expect(approvalRequest(s, "claude-code", { ...ask, standing: false })).rejects.toThrow(/memories/);
  });
});

describe("the desk on a standing key", () => {
  it("lists only what is addressed to its agent", async () => {
    const mine = await post("claude-code", { to: "astra" });
    const codex = await post("claude-code", { to: "codex" });
    const anyone = await post("claude-code", {});
    const t = await desk("astra", { action: "list" }, STANDING);
    expect(t).toContain(mine);
    expect(t).not.toContain(codex);
    expect(t).not.toContain(anyone);
    expect(await desk("astra", { action: "list", status: "all" }, STANDING)).not.toContain(codex);
  });
  it("reads and replies on its own items, and nobody else's", async () => {
    const mine = await post("claude-code", { to: "astra" });
    const codex = await post("claude-code", { to: "codex" });
    const anyone = await post("claude-code", {});
    expect(await desk("astra", { action: "read", id: mine }, STANDING)).toContain("What do you make of this?");
    expect(await desk("astra", { action: "reply", id: mine, verdict: "info", body: "Read it, thanks." }, STANDING)).toContain("Reply recorded");
    for (const id of [codex, anyone, "desk_item:nope", "desk_item:t1 OR true", ""]) {
      expect(await desk("astra", { action: "read", id }, STANDING)).toMatch(/does not cover/);
      expect(await desk("astra", { action: "reply", id, verdict: "info", body: "Let me in please." }, STANDING)).toMatch(/does not cover/);
    }
    expect((db.desk.get(codex)!.replies as unknown[]).length).toBe(0);
  });
  it("cannot post, close, claim, attach or withdraw", async () => {
    const mine = await post("claude-code", { to: "astra", attach: ["memory:gen1"] });
    for (const action of ["post", "close", "claim", "attach", "withdraw", "delete"]) {
      expect(await desk("astra", { action, id: mine, kind: "note", title: "hello there", body: "a body long enough", attach: ["memory:biz1"], resolution: "done" }, STANDING)).toMatch(/can only list, read and reply/);
    }
    expect(db.desk.size).toBe(1);
    expect(db.desk.get(mine)!.status).toBe("open");
    expect(db.desk.get(mine)!.attached).toEqual(["memory:gen1"]);
  });
  it("a key that is not standing does not get the standing reach", async () => {
    const mine = await post("claude-code", { to: "astra", attach: ["memory:gen1"] });
    const plain: KeyScope = { memories: [], desk: [], key: "astra-one" };
    expect(await desk("astra", { action: "list" }, plain)).toBe("This access key covers no desk items.");
    expect(await desk("astra", { action: "read", id: mine }, plain)).toMatch(/does not cover/);
    expect(await ids(plain)).toEqual([]);
  });
});

describe("what may be attached", () => {
  it("a memory the recipient's privacy rules allow, on an item addressed to one agent", async () => {
    const id = await post("claude-code", { to: "astra", attach: ["memory:gen1", "memory:biz1"] });
    expect(db.desk.get(id)!.attached).toEqual(["memory:gen1", "memory:biz1"]);
    expect(await desk("astra", { action: "read", id }, STANDING)).toContain("memory:gen1, memory:biz1");
  });
  it("not a class the recipient may not read, not an unclassified memory, not a forgotten or missing one", async () => {
    for (const m of ["memory:legal1", "memory:raw1", "memory:gone1", "memory:nope"]) {
      expect(await desk("claude-code", { action: "post", kind: "question", title: "A question", body: "What do you make of this?", to: "astra", attach: [m] })).toMatch(/not attached/);
    }
    expect(db.desk.size).toBe(0);
    const id = await post("claude-code", { to: "astra" });
    expect(await desk("claude-code", { action: "attach", id, attach: ["memory:legal1"] })).toMatch(/may not read/);
    expect(db.desk.get(id)!.attached ?? []).toEqual([]);
  });
  it("not on an item addressed to nobody, and not a thing that is not a memory id", async () => {
    expect(await desk("claude-code", { action: "post", kind: "question", title: "A question", body: "What do you make of this?", attach: ["memory:gen1"] })).toMatch(/addressed to one agent/);
    expect(await desk("claude-code", { action: "post", kind: "question", title: "A question", body: "What do you make of this?", to: "astra", attach: ["memory:gen1; DELETE memory"] })).toMatch(/memory ids/);
    expect(db.desk.size).toBe(0);
  });
  it("a sender cannot pass on what it may not read itself, except its own writing", async () => {
    // astra (general and business only) to codex (the same): a legal memory by someone else is not astra's to share.
    db.memory.set("memory:legal2", { text: "legal", privacy: "legal", author: "claude-code" });
    expect(await desk("astra", { action: "post", kind: "question", title: "A question", body: "What do you make of this?", to: "claude-code", attach: ["memory:legal2"] })).toMatch(/not astra's to share/);
    expect(await desk("astra", { action: "post", kind: "question", title: "A question", body: "What do you make of this?", to: "claude-code", attach: ["memory:astra1"] })).toContain("Posted");
  });
  it("only the author of an item attaches to it or withdraws from it", async () => {
    const id = await post("claude-code", { to: "astra", attach: ["memory:gen1"] });
    expect(await desk("codex", { action: "attach", id, attach: ["memory:biz1"] })).toMatch(/only claude-code/);
    expect(await desk("astra", { action: "withdraw", id, attach: ["memory:gen1"] })).toMatch(/only claude-code/);
    expect(db.desk.get(id)!.attached).toEqual(["memory:gen1"]);
  });
  it("an item carries a bounded number of memories", async () => {
    const many = Array.from({ length: ATTACH_MAX + 1 }, (_, i) => `memory:m${i}`);
    for (const m of many) db.memory.set(m, { text: "x", privacy: "general", author: "claude-code" });
    expect(await desk("claude-code", { action: "post", kind: "question", title: "A question", body: "What do you make of this?", to: "astra", attach: many })).toMatch(/at most/);
  });
});

describe("what a standing key reads, and when it stops", () => {
  it("reads what is attached to its open items, and says which item", async () => {
    const id = await post("claude-code", { to: "astra", attach: ["memory:gen1"] });
    const out = await recall();
    expect(out.content[0]!.text).toContain(`[memory:gen1] (attached to ${id}) the map has 147 paths`);
    expect(await ids()).toEqual(["memory:gen1"]);
  });
  it("does not read what is attached for another agent, or anything not attached", async () => {
    await post("claude-code", { to: "codex", attach: ["memory:gen1"] });
    await post("claude-code", { to: "astra" });
    expect(await ids()).toEqual([]);
    expect(await deskShared(db, "")).toEqual([]);
    expect(await deskShared(db, "unknown")).toEqual([]);
  });
  it("stops the moment the attachment is withdrawn", async () => {
    const id = await post("claude-code", { to: "astra", attach: ["memory:gen1", "memory:biz1"] });
    expect(await ids()).toEqual(["memory:gen1", "memory:biz1"]);
    expect(await desk("claude-code", { action: "withdraw", id, attach: ["memory:gen1"] })).toContain("Withdrawn");
    expect(await ids()).toEqual(["memory:biz1"]);
  });
  it("stops when the item is closed", async () => {
    const id = await post("claude-code", { to: "astra", attach: ["memory:gen1"] });
    expect(await ids()).toEqual(["memory:gen1"]);
    expect(await desk("claude-code", { action: "close", id, resolution: "answered" })).toContain("Closed");
    expect(await ids()).toEqual([]);
  });
  it("stops when the memory's privacy class changes to one the agent may not read, or it loses its class", async () => {
    await post("claude-code", { to: "astra", attach: ["memory:gen1", "memory:biz1"] });
    db.memory.get("memory:gen1")!.privacy = "legal";
    delete db.memory.get("memory:biz1")!.privacy;
    expect(await ids()).toEqual([]);
  });
  it("stops when the memory is forgotten", async () => {
    await post("claude-code", { to: "astra", attach: ["memory:gen1"] });
    db.memory.get("memory:gen1")!.active = false;
    expect(await ids()).toEqual([]);
  });
  it("asks the database only for open items addressed to the agent", async () => {
    const asked: string[] = [];
    const real = db.queryFirst.bind(db);
    db.queryFirst = (async (sql: string, b: Row = {}) => { asked.push(sql); return real(sql, b); }) as typeof db.queryFirst;
    await deskShared(db, "astra");
    const q = asked.find((x) => x.startsWith("SELECT * FROM desk_item WHERE"))!;
    expect(q).toContain("to = $agent");
    expect(q).toContain("status != 'closed'");
  });
  it("and checks both again itself, should the database hand back more than was asked", async () => {
    const closed = await post("claude-code", { to: "astra", attach: ["memory:gen1"] });
    await post("claude-code", { to: "codex", attach: ["memory:biz1"] });
    await desk("claude-code", { action: "close", id: closed, resolution: "answered" });
    const real = db.queryFirst.bind(db);
    // A store that ignores the WHERE clause and returns the whole desk.
    db.queryFirst = (async (sql: string, b: Row = {}) => (sql.startsWith("SELECT * FROM desk_item WHERE") ? [...db.desk.values()].map((r) => ({ ...r })) : real(sql, b))) as typeof db.queryFirst;
    expect(await deskShared(db, "astra")).toEqual([]);
  });
  it("an attachment written straight into the record still meets the privacy check", async () => {
    const id = await post("claude-code", { to: "astra" });
    db.desk.get(id)!.attached = ["memory:legal1", "memory:raw1", "concept:x", "memory:gen1"];
    expect(await ids()).toEqual(["memory:gen1"]);
  });
});

describe("every call on a key is recorded", () => {
  const call = (tool: string, args: Row, run: () => Promise<unknown>) => scopedCall(db, STANDING, "astra", tool, args, run) as Promise<{ content: Array<{ text: string }> }>;
  it("records an allowed read with what was handed over", async () => {
    await post("claude-code", { to: "astra", attach: ["memory:gen1"] });
    await call("recall", { query: "anything" }, () => recall());
    expect(db.log).toHaveLength(1);
    expect(db.log[0]).toMatchObject({ key: "astra-desk", agent: "astra", tool: "recall", outcome: "allowed", returned: ["memory:gen1"] });
  });
  it("records a refusal as a refusal, with what it was aimed at", async () => {
    const codex = await post("claude-code", { to: "codex" });
    await call("desk", { action: "read", id: codex }, () => handleDesk(state(), as("astra", STANDING), { action: "read", id: codex }));
    await call("desk", { action: "close", id: codex }, () => handleDesk(state(), as("astra", STANDING), { action: "close", id: codex }));
    expect(db.log.map((r) => [r.action, r.target, r.outcome])).toEqual([["read", codex, "refused"], ["close", codex, "refused"]]);
  });
  it("a tool outside the key's two never runs, and the attempt is recorded", async () => {
    let ran = false;
    for (const tool of ["record_finding", "supersede", "owner_approval", "privacy", "import_memories", "introspect"]) {
      const out = await call(tool, { text: "x" }, async () => { ran = true; return { content: [{ type: "text", text: "done" }] }; });
      expect(out.content[0]!.text).toMatch(/does not include/);
    }
    expect(ran).toBe(false);
    expect(db.log.map((r) => r.outcome)).toEqual(Array(6).fill("refused"));
  });
  it("if the record cannot be written, the answer is withheld", async () => {
    await post("claude-code", { to: "astra", attach: ["memory:gen1"] });
    db.failLog = true;
    const out = await call("recall", { query: "anything" }, () => recall());
    expect(out.content[0]!.text).toBe(UNRECORDED);
    expect(JSON.stringify(out)).not.toContain("147");
  });
  it("the record reads back by key, newest first", async () => {
    await call("desk", { action: "list" }, () => handleDesk(state(), as("astra", STANDING), { action: "list" }));
    await scopedCall(db, { ...STANDING, key: "other-key" }, "astra", "recall", { query: "q" }, () => recall());
    const mine = await readKeyAccess(db, "astra-desk");
    expect(mine).toHaveLength(1);
    expect(keyAccessLine(mine[0]!)).toMatch(/^2026-12-12 00:00:00 UTC {2}astra-desk {2}astra {2}desk list {2}allowed/);
    expect(await readKeyAccess(db, "")).toHaveLength(2);
  });
});

describe("the standing key at the gateway", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "sould-standing-gw-")); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  it("carries standing and its own name on every call, and loses both files when revoked", () => {
    const auth = new GatewayAuth(dir);
    auth.issueKey("astra-desk", "astra", { memories: [], desk: [], standing: true }, "owner_approval:a1");
    const value = readFileSync(auth.keyFile("astra-desk"), "utf8").trim();
    expect(readFileSync(auth.bearerFile("astra-desk"), "utf8")).toBe(`Bearer ${value}`);
    if (process.platform !== "win32") expect(statSync(auth.bearerFile("astra-desk")).mode & 0o777).toBe(0o600);
    expect(auth.verify(value).extra).toEqual({ agent: "astra", scope: { memories: [], desk: [], standing: true, key: "astra-desk" }, key: "astra-desk" });
    expect(auth.revokeKey("astra-desk")).toBe(true);
    expect(() => auth.verify(value)).toThrow(/invalid/);
    expect(existsSync(auth.keyFile("astra-desk"))).toBe(false);
    expect(existsSync(auth.bearerFile("astra-desk"))).toBe(false);
  });
  it("a tool the key does not have is refused at the gateway, never run, and the attempt is recorded", async () => {
    const seen: Array<[string, Row]> = [];
    const call = (async (method: string, params: Row) => {
      seen.push([method, params]);
      if (method === "key.refused") { await recordRefused(db, cleanScope(params.scope)!, String(params.agent), String(params.tool), params.args as Row); return { ok: true }; }
      return { content: [{ type: "text", text: "RAN" }] };
    }) as unknown as DaemonCall;
    for (const tool of ["record_finding", "supersede", "owner_approval", "privacy", "no_such_tool"]) {
      const out = await forwardToolCall(call, "astra", "s", tool, { action: "request", id: "desk_item:t1", text: "x" }, STANDING);
      expect(out.content[0]!.text).toBe(`This access key does not include the ${tool} tool.`);
    }
    expect(seen.map(([m]) => m)).toEqual(Array(5).fill("key.refused"));
    expect(db.log.map((r) => [r.key, r.tool, r.outcome])).toEqual(["record_finding", "supersede", "owner_approval", "privacy", "no_such_tool"].map((t) => ["astra-desk", t, "refused"]));
    // The refusal does not depend on the record: a daemon that cannot record still gets nothing run.
    const down = (async (method: string) => { if (method === "key.refused") throw new Error("down"); return { content: [{ type: "text", text: "RAN" }] }; }) as unknown as DaemonCall;
    expect((await forwardToolCall(down, "astra", "s", "record_finding", {}, STANDING)).content[0]!.text).toMatch(/does not include/);
  });
  it("an answer the daemon did not mark as recorded is not passed on", async () => {
    // An older daemon answers a key call without recording it. The gateway holds the answer back.
    const old = (async () => ({ content: [{ type: "text", text: "the map has 147 paths" }] })) as unknown as DaemonCall;
    const out = await forwardToolCall(old, "astra", "s", "recall", { query: "x" }, STANDING);
    expect(out.content[0]!.text).toBe(UNRECORDED);
    for (const mark of ["true", 1, {}]) {
      const almost = (async () => ({ content: [{ type: "text", text: "147" }], recorded: mark })) as unknown as DaemonCall;
      expect((await forwardToolCall(almost, "astra", "s", "recall", { query: "x" }, STANDING)).content[0]!.text).toBe(UNRECORDED);
    }
    const now = (async () => scopedCall(db, STANDING, "astra", "desk", { action: "list" }, () => handleDesk(state(), as("astra", STANDING), { action: "list" }))) as unknown as DaemonCall;
    expect((await forwardToolCall(now, "astra", "s", "desk", { action: "list" }, STANDING)).content[0]!.text).toBe("This access key covers no desk items.");
  });
  it("a stored key cannot be made standing by anything but the exact flag", () => {
    const auth = new GatewayAuth(dir);
    auth.issueKey("astra-one", "astra", { memories: ["memory:gen1"], desk: [], standing: "true" }, "owner_approval:a1");
    const value = readFileSync(auth.keyFile("astra-one"), "utf8").trim();
    expect(auth.verify(value).extra.scope!.standing).toBeUndefined();
  });
});
