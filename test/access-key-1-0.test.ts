/**
 * Sould 1.0 access keys: a revocable credential the owner issues for one narrow job. Each test
 * is a way the key could reach past its scope, outlive its revocation, or be made without him.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, readFileSync, rmSync, statSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanScope, SCOPED_KEY_TOOLS, _resetAccessCache } from "../src/engine/access.js";
import { OwnerKey, approvalRequest, approvalDecide, approvalRedeem, approvalRead } from "../src/engine/owner.js";
import { handleOwnerApproval, handleOwnerPage, setOwnerKeyForTests } from "../src/tools/owner.js";
import { scopedRecall } from "../src/engine/tools/recall.js";
import { handleDesk } from "../src/tools/desk.js";
import { GatewayAuth } from "../src/gateway/auth.js";
import { forwardToolCall, gatewayTools, isLocalOnly, type DaemonCall } from "../src/gateway/index.js";
import type { GlobalPluginState, SessionState } from "../src/engine/state.js";
import { FakeOwnerStore } from "./helpers/fake-owner-store.js";
import { FakeDeskAndOwner } from "./helpers/fake-desk-owner.js";

const PASS = "blue heron at low tide";
let dir: string, key: OwnerKey, store: FakeOwnerStore;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sould-key-"));
  key = new OwnerKey(join(dir, "owner")); key.set(PASS);
  store = new FakeOwnerStore();
  setOwnerKeyForTests(key);
  _resetAccessCache(); process.env.SOULD_ACCESS_FILE = "/nonexistent/access.json";
});
afterEach(() => { setOwnerKeyForTests(null); rmSync(dir, { recursive: true, force: true }); delete process.env.SOULD_ACCESS_FILE; _resetAccessCache(); });

const ask = { kind: "issue_key", name: "astra-first-contact", agent: "astra", memories: ["memory:test1"], desk: ["desk_item:t1"] };
const text = async (p: Promise<{ content: Array<{ text: string }> }>) => (await p).content[0]!.text;
const session = (agent: string, scope?: { memories: string[]; desk: string[] }) => ({ sessionId: "s", agent, scope }) as unknown as SessionState;

describe("a scope read off a call", () => {
  it("no scope stays no scope", () => { expect(cleanScope(undefined)).toBeUndefined(); });
  it("a damaged scope becomes the empty scope, never no scope", () => {
    for (const bad of [null, "all", 7, [], { memories: "memory:a" }, { memories: ["*"], desk: ["desk_item:*"] }]) {
      expect(cleanScope(bad)).toEqual({ memories: [], desk: [] });
    }
  });
  it("keeps only well-formed ids", () => {
    expect(cleanScope({ memories: ["memory:a1", "memory:a1", "memory:b; DELETE memory", "concept:x"], desk: ["desk_item:t1", "memory:a1"] }))
      .toEqual({ memories: ["memory:a1"], desk: ["desk_item:t1"] });
  });
  it("a scoped key gets two tools", () => { expect([...SCOPED_KEY_TOOLS].sort()).toEqual(["desk", "recall"]); });
});

describe("issuing takes the owner", () => {
  it("the owner reads exactly what the key can reach", async () => {
    const a = await approvalRequest(store, "claude-code", ask);
    expect(a.shown).toContain('named "astra-first-contact" for the agent "astra"');
    expect(a.shown).toContain("memory:test1");
    expect(a.shown).toContain("desk_item:t1");
  });
  it("refuses a local agent's name, a missing scope, and ids that are not ids", async () => {
    await expect(approvalRequest(store, "claude-code", { ...ask, agent: "claude-code" })).rejects.toThrow(/not a local agent/);
    await expect(approvalRequest(store, "claude-code", { ...ask, memories: [], desk: [] })).rejects.toThrow(/memories/);
    await expect(approvalRequest(store, "claude-code", { ...ask, memories: ["memory:test1", "everything"] })).rejects.toThrow(/every id/);
    await expect(approvalRequest(store, "claude-code", { ...ask, name: "x" })).rejects.toThrow(/name/);
  });
  it("an agent from outside cannot ask for a key", async () => {
    const out = await text(handleOwnerApproval({ store } as unknown as GlobalPluginState, session("astra"), { action: "request", ...ask }));
    expect(out).toContain("only an agent on the owner's machine");
    expect(store.rows.size).toBe(0);
  });
  it("nothing is redeemed before he approves, or after he denies", async () => {
    const a = await approvalRequest(store, "claude-code", ask);
    await expect(approvalRedeem(store, "gateway", a.id, "issue_key")).rejects.toThrow(/still waiting/);
    await approvalDecide(store, key, { id: a.id, decision: "deny", passphrase: PASS });
    await expect(approvalRedeem(store, "gateway", a.id, "issue_key")).rejects.toThrow(/denied/);
  });
  it("redeeming hands back what he approved, once", async () => {
    const a = await approvalRequest(store, "claude-code", ask);
    await approvalDecide(store, key, { id: a.id, decision: "approve", passphrase: PASS });
    const out = await handleOwnerPage({ store } as unknown as GlobalPluginState, {} as SessionState, { op: "redeem", id: a.id, kind: "issue_key" });
    expect(out).toMatchObject({ ok: true, content: { name: "astra-first-contact", agent: "astra", memories: ["memory:test1"], desk: ["desk_item:t1"] } });
    expect(await handleOwnerPage({ store } as unknown as GlobalPluginState, {} as SessionState, { op: "redeem", id: a.id, kind: "issue_key" })).toMatchObject({ ok: false });
  });
  it("a record whose content was widened after he approved is refused", async () => {
    const a = await approvalRequest(store, "claude-code", ask);
    await approvalDecide(store, key, { id: a.id, decision: "approve", passphrase: PASS });
    (store.rows.get(a.id)!.content as { memories: string[] }).memories = ["memory:test1", "memory:custody1"];
    await expect(approvalRedeem(store, "gateway", a.id, "issue_key")).rejects.toThrow(/different content/);
    expect((await approvalRead(store, a.id)).status).toBe("granted");
  });
  it("an approval for something else cannot be redeemed as a key", async () => {
    const a = await approvalRequest(store, "claude-code", { kind: "confirm_memory", text: "The snowman map has 146 paths." });
    await approvalDecide(store, key, { id: a.id, decision: "approve", passphrase: PASS });
    await expect(approvalRedeem(store, "gateway", a.id, "issue_key")).rejects.toThrow(/approves a confirm_memory/);
  });
});

describe("the key at the gateway", () => {
  const scope = { memories: ["memory:test1"], desk: ["desk_item:t1"] };
  const value = (auth: GatewayAuth, name: string) => readFileSync(auth.keyFile(name), "utf8").trim();
  it("only its hash is kept, and its value sits in a file only the owner can read", () => {
    const auth = new GatewayAuth(join(dir, "gw"));
    const file = auth.issueKey("first", "astra", scope, "owner_approval:a1");
    const v = value(auth, "first");
    expect(v).toMatch(/^sould_key_/);
    expect(readFileSync(join(dir, "gw", "keys.json"), "utf8")).not.toContain(v);
    if (process.platform !== "win32") expect(statSync(file).mode & 0o077).toBe(0);
  });
  it("carries its agent and scope, and a second gateway process sees it", () => {
    const auth = new GatewayAuth(join(dir, "gw"));
    auth.issueKey("first", "astra", scope, "owner_approval:a1");
    const other = new GatewayAuth(join(dir, "gw"));
    expect(other.verify(value(auth, "first")).extra).toEqual({ agent: "astra", scope: { ...scope, key: "first" }, key: "first" });
  });
  it("revoked by another process, it stops working at once", () => {
    const running = new GatewayAuth(join(dir, "gw"));
    running.issueKey("first", "astra", scope, "owner_approval:a1");
    const v = value(running, "first");
    expect(running.verify(v).extra.key).toBe("first");
    expect(new GatewayAuth(join(dir, "gw")).revokeKey("first")).toBe(true); // the command line, a separate process
    expect(() => running.verify(v)).toThrow(/invalid/);
    expect(existsSync(running.keyFile("first"))).toBe(false);
    expect(new GatewayAuth(join(dir, "gw")).revokeKey("first")).toBe(false);
  });
  it("a made-up key, a near miss and an empty one are refused", () => {
    const auth = new GatewayAuth(join(dir, "gw"));
    auth.issueKey("first", "astra", scope, "owner_approval:a1");
    const v = value(auth, "first");
    for (const bad of ["sould_key_made_up", v.slice(0, -1), v + "x", "", "sould_key_"]) expect(() => auth.verify(bad)).toThrow(/invalid/);
  });
  it("refuses a local agent's name and a second key of the same name", () => {
    const auth = new GatewayAuth(join(dir, "gw"));
    expect(() => auth.issueKey("first", "codex", scope, "x")).toThrow(/cannot be used/);
    auth.issueKey("first", "astra", scope, "x");
    expect(() => auth.issueKey("first", "astra", scope, "x")).toThrow(/already exists/);
  });
  it("a stored key whose scope was damaged reads nothing, and still counts as scoped", () => {
    const auth = new GatewayAuth(join(dir, "gw"));
    auth.issueKey("first", "astra", scope, "x");
    const v = value(auth, "first");
    const file = join(dir, "gw", "keys.json");
    const keys = JSON.parse(readFileSync(file, "utf8")) as Record<string, { scope?: unknown }>;
    for (const k of Object.values(keys)) delete k.scope;
    writeFileSync(file, JSON.stringify(keys));
    expect(auth.verify(v).extra).toEqual({ agent: "astra", scope: { memories: [], desk: [], key: "first" }, key: "first" });
  });
  it("the off switch for everything takes the keys too", () => {
    const auth = new GatewayAuth(join(dir, "gw"));
    auth.issueKey("first", "astra", scope, "x");
    const v = value(auth, "first");
    auth.revokeAll();
    expect(() => auth.verify(v)).toThrow(/invalid/);
  });
  it("a call on a key reaches the daemon with its scope, and only for the two tools", async () => {
    const sent: Array<{ method: string; params: Record<string, unknown> }> = [];
    const call: DaemonCall = async (method, params) => { sent.push({ method, params }); return { content: [{ type: "text", text: "ok" }], recorded: true } as never; };
    expect((await forwardToolCall(call, "astra", "s1", "recall", { query: "anything" }, scope)).content[0]!.text).toBe("ok");
    expect(sent[0]!.params.scope).toEqual(scope);
    for (const tool of ["record_finding", "supersede", "import_memories", "owner_approval"]) {
      expect((await forwardToolCall(call, "astra", "s1", tool, {}, scope)).content[0]!.text).toContain("does not include");
    }
    // Nothing but the one recall ran. Each refused attempt went to the daemon only to be recorded.
    expect(sent.filter((s) => s.method !== "key.refused")).toHaveLength(1);
    expect(sent.filter((s) => s.method === "key.refused").map((s) => s.params.tool)).toEqual(["record_finding", "supersede", "import_memories", "owner_approval"]);
    expect(gatewayTools(true).map((t) => t.name).sort()).toEqual(["desk", "recall"]);
  });
});

describe("what a key can read", () => {
  const memories: Record<string, { text: string; active?: boolean }> = {
    "memory:test1": { text: "The test record." },
    "memory:custody1": { text: "A private family record." },
    "memory:gone1": { text: "A forgotten record.", active: false },
  };
  const mem = { isAvailable: () => true, queryFirst: async <T>(sql: string) => { const id = sql.match(/FROM (memory:\w+)$/)?.[1]; const r = id && memories[id]; return (r ? [{ id, ...r }] : []) as T[]; } };
  it("recall hands over the named memories and nothing else", async () => {
    const out = (await scopedRecall(mem, ["memory:test1"])).content[0]!.text;
    expect(out).toContain("The test record.");
    expect(out).not.toContain("family");
  });
  it("an empty scope, a forgotten memory and a malformed id give nothing", async () => {
    expect((await scopedRecall(mem, [])).content[0]!.text).toBe("This access key reads no memories.");
    expect((await scopedRecall(mem, ["memory:gone1", "memory:nope", "memory:custody1; SELECT * FROM memory"])).content[0]!.text).toBe("This access key reads no memories.");
  });
  it("on the desk it lists, reads and replies on its own item only", async () => {
    const both = new FakeDeskAndOwner(store);
    const state = { store: both } as unknown as GlobalPluginState;
    const mine = (await text(handleDesk(state, session("claude-code"), { action: "post", kind: "question", title: "First contact", body: "Reply with the check phrase.", to: "astra" }))).match(/desk_item:\w+/)![0];
    const other = (await text(handleDesk(state, session("claude-code"), { action: "post", kind: "note", title: "Custody notes", body: "Private.", to: "astra" }))).match(/desk_item:\w+/)![0];
    const keyed = session("astra", { memories: [], desk: [mine] });
    const list = await text(handleDesk(state, keyed, { action: "list" }));
    expect(list).toContain(mine);
    expect(list).not.toContain(other);
    expect(await text(handleDesk(state, keyed, { action: "read", id: mine }))).toContain("Reply with the check phrase.");
    // the other item was left for astra too, and the key still does not cover it
    expect(await text(handleDesk(state, keyed, { action: "read", id: other }))).toContain("does not cover");
    expect(await text(handleDesk(state, keyed, { action: "reply", id: other, verdict: "info", body: "hello" }))).toContain("does not cover");
    for (const action of ["post", "claim", "close"]) expect(await text(handleDesk(state, keyed, { action, id: mine, kind: "note", title: "Something else", body: "A new item.", resolution: "Closed by the key." }))).toContain("can only list, read and reply");
    expect(both.desk.size).toBe(2);
    expect(await text(handleDesk(state, session("astra", { memories: [], desk: [] }), { action: "list" }))).toBe("This access key covers no desk items.");
  });
});

describe("the owner page stays on his own computer", () => {
  const h = (extra: Record<string, string> = {}) => ({ host: "127.0.0.1:19780", ...extra });
  it("answers a request made straight from this computer", () => {
    expect(isLocalOnly("127.0.0.1", h())).toBe(true);
    expect(isLocalOnly("::ffff:127.0.0.1", { host: "localhost:19780" })).toBe(true);
    expect(isLocalOnly("::1", { host: "[::1]:19780" })).toBe(true);
  });
  it("refuses anything that came through a tunnel or a proxy, even from loopback", () => {
    expect(isLocalOnly("127.0.0.1", h({ "x-forwarded-for": "203.0.113.9" }))).toBe(false);
    expect(isLocalOnly("127.0.0.1", h({ "cf-connecting-ip": "203.0.113.9" }))).toBe(false);
    expect(isLocalOnly("127.0.0.1", h({ "cf-ray": "abc" }))).toBe(false);
    expect(isLocalOnly("127.0.0.1", { host: "mcp.sould.dev" })).toBe(false);
    expect(isLocalOnly("127.0.0.1", {})).toBe(false);
  });
  it("refuses another machine", () => {
    expect(isLocalOnly("192.168.1.20", h())).toBe(false);
    expect(isLocalOnly(undefined, h())).toBe(false);
  });
});
