/**
 * Sould 1.0 events: telling the other model that desk work is waiting. Each test is a way an
 * event could go to the wrong party, go twice, loop, leak, skip the record, or be forged.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync, statSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import type { Server as HttpServer } from "node:http";
import {
  EventHub, EventError, eventCatalog, eventsOwed, sign, canonical, isPrivateAddress, safePost,
  EVENT_NAME, MAX_EVENTS_PER_ITEM, MAX_EVENTS_PER_HOUR, MAX_ATTEMPTS, MAX_SUBSCRIPTIONS_PER_KEY, E_FORBIDDEN, E_INVALID, E_CALLBACK,
  type FeedItem, type WebhookResult,
} from "../src/gateway/events.js";
import { GatewayAuth } from "../src/gateway/auth.js";
import { buildApp, makeEventHub, type DaemonCall } from "../src/gateway/index.js";
import type { KeyScope } from "../src/engine/access.js";
import { keyEvents } from "../src/engine/key-events.js";

const SECRET = "whsec_" + Buffer.alloc(32, 7).toString("base64");
const URL1 = "https://hooks.example.com/a", URL2 = "https://hooks.example.com/b";
const item = (over: Partial<FeedItem> = {}): FeedItem => ({ id: "desk_item:a1", kind: "review", title: "Count the roads", author: "claude-code", status: "open", replies: 0, lastReplyAuthor: "", ...over });

let dir: string, now: number, feed: FeedItem[], posts: Array<{ url: string; headers: Record<string, string>; body: string }>, records: string[], order: string[];
let keys: Record<string, { agent: string; scope: KeyScope }>;
let answer: (url: string, body: string) => WebhookResult | Promise<WebhookResult>;
let recordFails: boolean, logs: string[], feedScopes: string[];
const echo = (_u: string, body: string): WebhookResult => { const b = JSON.parse(body) as { type?: string; challenge?: string }; return { status: 200, body: b.type === "verification" ? JSON.stringify({ challenge: b.challenge }) : "{}" }; };
let bodyLimit: number | undefined;
const hub = () => new EventHub(dir, {
  get bodyLimit() { return bodyLimit; },
  post: async (url, headers, body) => { posts.push({ url, headers, body }); order.push("post"); return answer(url, body); },
  feed: async (_agent, scope) => { feedScopes.push(scope.key ?? ""); return feed; },
  record: async (_s, _a, it) => { if (recordFails) throw new Error("record down"); records.push(it); order.push("record"); },
  keyScope: (n) => keys[n],
  now: () => now, log: (m) => logs.push(m), wait: async () => {},
});
const sub = (h: EventHub, url = URL1, key = "astra-desk", over: Record<string, unknown> = {}) => h.subscribe(key, { name: EVENT_NAME, arguments: {}, delivery: { mode: "webhook", url, secret: SECRET }, cursor: null, ...over });
const events = () => posts.filter((p) => !p.body.includes('"verification"'));
const code = async (p: Promise<unknown>) => { try { await p; return 0; } catch (e) { return e instanceof EventError ? e.code : -1; } };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sould-events-")); now = Date.UTC(2026, 11, 13, 1, 0, 0);
  feed = [item()]; posts = []; records = []; order = []; logs = []; feedScopes = []; recordFails = false; answer = echo; bodyLimit = undefined;
  keys = { "astra-desk": { agent: "astra", scope: { memories: [], desk: [], standing: true, key: "astra-desk" } }, "astra-plain": { agent: "astra", scope: { memories: [], desk: ["desk_item:a1"], key: "astra-plain" } } };
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("what an event is owed for", () => {
  it("a new item from another agent, and a reply from another agent", () => {
    expect(eventsOwed("astra", [item()])).toMatchObject([{ eventId: "evt_a1_0", reason: "assigned", from: "claude-code" }]);
    expect(eventsOwed("astra", [item({ replies: 2, lastReplyAuthor: "claude-code" })])).toMatchObject([{ eventId: "evt_a1_r2", reason: "reply", replyNumber: 2 }]);
  });
  it("never the agent's own writing, a closed item, or one that waits for Charles", () => {
    expect(eventsOwed("astra", [item({ author: "astra" })])).toEqual([]);
    expect(eventsOwed("astra", [item({ replies: 1, lastReplyAuthor: "astra" })])).toEqual([]);
    expect(eventsOwed("astra", [item({ status: "closed" }), item({ status: "needs_charles", replies: 3, lastReplyAuthor: "claude-code" })])).toEqual([]);
    expect(eventsOwed("astra", [item({ id: "desk_item:a1; DROP" })])).toEqual([]);
  });
  it("the catalogue offers one event whose payload has no body and no memory", () => {
    const c = eventCatalog();
    expect(c.map((e) => e.name)).toEqual([EVENT_NAME]);
    const props = Object.keys((c[0]!.payloadSchema as { properties: object }).properties).sort();
    expect(props).toEqual(["from", "item_id", "kind", "reason", "reply_number", "title"]);
  });
});

describe("who may subscribe, and to what", () => {
  it("a standing key, and nobody else", async () => {
    expect((await sub(hub())).id).toMatch(/^sub_[0-9a-f]{24}$/);
    expect(await code(sub(hub(), URL1, "astra-plain"))).toBe(E_FORBIDDEN);
    expect(await code(sub(hub(), URL1, "no-such-key"))).toBe(E_FORBIDDEN);
    expect(await code(hub().subscribe(undefined, { name: EVENT_NAME, arguments: {}, delivery: { mode: "webhook", url: URL1, secret: SECRET } }))).toBe(E_FORBIDDEN);
  });
  it("refuses an unknown event, arguments, a non-https or dressed-up address, a weak secret, another delivery mode", async () => {
    const h = hub();
    expect(await code(sub(h, URL1, "astra-desk", { name: "memory.created" }))).toBe(E_INVALID);
    expect(await code(sub(h, URL1, "astra-desk", { arguments: { agent: "codex" } }))).toBe(E_INVALID);
    for (const url of ["http://hooks.example.com/a", "https://user:pw@hooks.example.com/a", "not a url", "file:///etc/passwd"]) expect(await code(sub(h, url))).toBe(E_INVALID);
    for (const secret of ["", "plain", "whsec_" + Buffer.alloc(8).toString("base64"), "whsec_!!!"]) expect(await code(sub(h, URL1, "astra-desk", { delivery: { mode: "webhook", url: URL1, secret } }))).toBe(E_INVALID);
    expect(await code(sub(h, URL1, "astra-desk", { delivery: { mode: "poll", url: URL1, secret: SECRET } }))).toBe(E_INVALID);
    expect(h.list()).toEqual([]);
  });
  it("proves the address with a signed challenge before storing anything", async () => {
    answer = () => ({ status: 200, body: JSON.stringify({ challenge: "something else" }) });
    expect(await code(sub(hub()))).toBe(E_CALLBACK);
    answer = () => ({ status: 500, body: "" });
    expect(await code(sub(hub()))).toBe(E_CALLBACK);
    answer = () => { throw new Error("timed out"); };
    expect(await code(sub(hub()))).toBe(E_CALLBACK);
    expect(hub().list()).toEqual([]);
    const v = posts[0]!;
    expect(v.headers["webhook-id"]).toMatch(/^msg_verification_/);
    expect(v.headers["webhook-signature"]).toBe(sign(SECRET, v.headers["webhook-id"]!, Number(v.headers["webhook-timestamp"]), v.body));
  });
  it("the same request again is the same subscription, not a second one", async () => {
    const h = hub();
    const a = await sub(h), b = await sub(h);
    expect(b.id).toBe(a.id);
    expect(h.list()).toHaveLength(1);
    expect(posts).toHaveLength(1); // verified once
    expect(canonical({ b: 1, a: { d: 2, c: 3 } })).toBe(canonical({ a: { c: 3, d: 2 }, b: 1 }));
  });
  it("keeps the secret in a private file and never lists it", async () => {
    const h = hub(); await sub(h);
    if (process.platform !== "win32") expect(statSync(join(dir, "subscriptions.json")).mode & 0o777).toBe(0o600);
    expect(JSON.stringify(h.list())).not.toContain("whsec_");
    expect(readFileSync(join(dir, "subscriptions.json"), "utf8")).toContain("whsec_");
  });
  it("a key has a bounded number of subscriptions", async () => {
    const h = hub();
    for (let i = 0; i < MAX_SUBSCRIPTIONS_PER_KEY; i++) await sub(h, `https://hooks.example.com/${i}`);
    expect(await code(sub(h, "https://hooks.example.com/one-more"))).toBe(E_FORBIDDEN);
  });
  it("unsubscribe is idempotent and touches only the caller's own subscription", async () => {
    keys["codex-desk"] = { agent: "codex", scope: { memories: [], desk: [], standing: true, key: "codex-desk" } };
    const h = hub(); await sub(h); await sub(h, URL1, "codex-desk");
    const args = { name: EVENT_NAME, arguments: {}, delivery: { mode: "webhook", url: URL1 } };
    expect(h.unsubscribe("astra-desk", args)).toEqual({});
    expect(h.unsubscribe("astra-desk", args)).toEqual({});
    expect(h.list().map((s) => s.key)).toEqual(["codex-desk"]);
  });
});

describe("a delivery", () => {
  it("is one signed post with the item's id and title, and nothing of its body", async () => {
    const h = hub(); const s = await sub(h);
    expect(await h.tick()).toMatchObject({ sent: 1, failed: 0 });
    const [e] = events();
    const body = JSON.parse(e!.body) as { eventId: string; name: string; data: Record<string, unknown>; cursor: null; timestamp: string };
    expect(body).toMatchObject({ eventId: "evt_a1_0", name: EVENT_NAME, cursor: null, data: { item_id: "desk_item:a1", reason: "assigned", kind: "review", title: "Count the roads", from: "claude-code", reply_number: 0 } });
    expect(Object.keys(body.data).sort()).toEqual(["from", "item_id", "kind", "reason", "reply_number", "title"]);
    expect(e!.headers).toMatchObject({ "Content-Type": "application/json", "webhook-id": "evt_a1_0", "X-MCP-Subscription-Id": s.id });
    const ts = e!.headers["webhook-timestamp"]!;
    const expected = "v1," + createHmac("sha256", Buffer.alloc(32, 7)).update(`evt_a1_0.${ts}.${e!.body}`).digest("base64");
    expect(e!.headers["webhook-signature"]).toBe(expected);
    expect(Number(ts)).toBe(Math.floor(now / 1000));
  });
  it("is written to the access record first, and not sent if the record fails", async () => {
    const h = hub(); await sub(h); order = [];
    await h.tick();
    expect(order).toEqual(["record", "post"]);
    expect(records).toEqual(["desk_item:a1"]);
    feed = [item({ id: "desk_item:b2" })]; recordFails = true;
    expect(await h.tick()).toMatchObject({ sent: 0, failed: 1 });
    expect(events()).toHaveLength(1);
    recordFails = false;
    expect(await h.tick()).toMatchObject({ sent: 1 });
  });
});

describe("no event is delivered twice", () => {
  it("not on the next pass, after a restart, after a refresh, or after unsubscribing and subscribing again", async () => {
    const h = hub(); await sub(h);
    await h.tick(); await h.tick();
    expect(events()).toHaveLength(1);
    const restarted = hub();
    await restarted.tick();
    await sub(restarted); await restarted.tick();
    restarted.unsubscribe("astra-desk", { name: EVENT_NAME, arguments: {}, delivery: { mode: "webhook", url: URL1 } });
    await sub(restarted); await restarted.tick();
    await sub(restarted, URL2); await restarted.tick();
    expect(events()).toHaveLength(1);
  });
  it("two passes at the same moment send one event", async () => {
    const h = hub(); await sub(h);
    let release!: () => void; const gate = new Promise<void>((r) => { release = r; });
    answer = async (u, b) => { await gate; return echo(u, b); };
    const a = h.tick(), b = h.tick();
    release(); await Promise.all([a, b]);
    expect(events()).toHaveLength(1);
  });
  it("a retry carries the same id and body with a fresh signature", async () => {
    const h = hub(); await sub(h);
    let n = 0;
    answer = (u, b) => (b.includes("verification") ? echo(u, b) : (++n < 3 ? (now += 5000, { status: 503, body: "" }) : { status: 200, body: "{}" }));
    expect(await h.tick()).toMatchObject({ sent: 1 });
    const e = events();
    expect(e).toHaveLength(3);
    expect(new Set(e.map((x) => x.headers["webhook-id"])).size).toBe(1);
    expect(new Set(e.map((x) => x.body)).size).toBe(1);
    expect(new Set(e.map((x) => x.headers["webhook-signature"])).size).toBe(3);
  });
  it("gives up after a bounded number of passes and never sends it later", async () => {
    const h = hub(); await sub(h);
    answer = (u, b) => (b.includes("verification") ? echo(u, b) : { status: 503, body: "" });
    for (let i = 0; i < MAX_ATTEMPTS + 3; i++) await h.tick();
    const tried = events().length;
    expect(tried).toBe(MAX_ATTEMPTS * 3);
    answer = echo;
    await h.tick();
    expect(events().length).toBe(tried);
    expect(logs.some((l) => l.includes("gave up"))).toBe(true);
  });
  it("a receiver that says gone loses its subscription; one that says too large is not retried", async () => {
    const h = hub(); await sub(h);
    answer = (u, b) => (b.includes("verification") ? echo(u, b) : { status: 410, body: "" });
    expect(await h.tick()).toMatchObject({ dropped: 1 });
    expect(h.list()).toEqual([]);
    await sub(h, URL2);
    answer = (u, b) => (b.includes("verification") ? echo(u, b) : { status: 413, body: "" });
    await h.tick(); await h.tick();
    expect(events().filter((e) => e.url === URL2)).toHaveLength(1);
  });
});

describe("a reply loop stops", () => {
  it("the agent's own reply causes no event; the other side's reply causes exactly one", async () => {
    const h = hub(); await sub(h); await h.tick();
    feed = [item({ replies: 1, lastReplyAuthor: "astra" })];
    await h.tick(); await h.tick();
    expect(events()).toHaveLength(1);
    feed = [item({ replies: 2, lastReplyAuthor: "claude-code" })];
    await h.tick(); await h.tick();
    expect(events().map((e) => (JSON.parse(e.body) as { eventId: string }).eventId)).toEqual(["evt_a1_0", "evt_a1_r2"]);
  });
  it("one item cannot produce more than its ceiling of events, however long two models go back and forth", async () => {
    const h = hub(); await sub(h); await h.tick();
    for (let r = 2; r <= 60; r += 2) { feed = [item({ replies: r, lastReplyAuthor: "claude-code" })]; now += 10 * 60_000; await h.tick(); }
    expect(events()).toHaveLength(MAX_EVENTS_PER_ITEM);
    expect(logs.some((l) => l.includes("ceiling"))).toBe(true);
  });
  it("a key cannot be sent more than its hourly ceiling", async () => {
    const h = hub(); await sub(h);
    feed = Array.from({ length: MAX_EVENTS_PER_HOUR + 6 }, (_, i) => item({ id: `desk_item:m${i}` }));
    await h.tick(); await h.tick();
    expect(events()).toHaveLength(MAX_EVENTS_PER_HOUR);
    now += 61 * 60_000;
    await h.tick();
    // The six that waited go first; what is left of the hour goes to reminders for the unanswered, and no further.
    const after = events().slice(MAX_EVENTS_PER_HOUR).map((p) => (JSON.parse(p.body) as { eventId: string }).eventId);
    expect(after.slice(0, 6).every((id) => /^evt_m\d+_0$/.test(id))).toBe(true);
    expect(after.slice(6).every((id) => /_n1$/.test(id))).toBe(true);
    expect(events()).toHaveLength(2 * MAX_EVENTS_PER_HOUR);
  });
});

describe("when access ends, events end", () => {
  it("a revoked key's subscription is dropped before anything is sent", async () => {
    const h = hub(); await sub(h);
    delete keys["astra-desk"];
    expect(await h.tick()).toMatchObject({ sent: 0, dropped: 1 });
    expect(events()).toEqual([]);
    expect(h.list()).toEqual([]);
  });
  it("so is one whose key stopped being standing, changed agent, or whose time ran out", async () => {
    const h = hub(); await sub(h);
    keys["astra-desk"] = { agent: "astra", scope: { memories: [], desk: [], key: "astra-desk" } };
    expect(await h.tick()).toMatchObject({ sent: 0, dropped: 1 });
    keys["astra-desk"] = { agent: "astra", scope: { memories: [], desk: [], standing: true, key: "astra-desk" } };
    await sub(h); keys["astra-desk"]!.agent = "codex";
    expect(await h.tick()).toMatchObject({ sent: 0, dropped: 1 });
    keys["astra-desk"]!.agent = "astra";
    const s = await sub(h);
    now = Date.parse(s.refreshBefore) + 1;
    expect(await h.tick()).toMatchObject({ sent: 0, dropped: 1 });
    expect(events()).toEqual([]);
  });
});

describe("the daemon's side", () => {
  class Db {
    log: Array<Record<string, unknown>> = [];
    isAvailable() { return true; }
    async queryExec() { /* unused */ }
    async queryFirst<T>(sql: string, b: Record<string, unknown> = {}): Promise<T[]> {
      if (sql.startsWith("CREATE key_access")) { this.log.push(b.entry as Record<string, unknown>); return [{ id: "key_access:1" } as T]; }
      if (sql.startsWith("SELECT * FROM desk_item WHERE")) {
        return [
          { id: "desk_item:a1", kind: "review", title: "For astra", body: "SECRET BODY", author: "claude-code", to: "astra", status: "open", replies: [{ author: "claude-code", body: "SECRET REPLY", verdict: "info" }], attached: ["memory:x"] },
          { id: "desk_item:c1", kind: "task", title: "For codex", body: "x", author: "claude-code", to: "codex", status: "open", replies: [] },
          { id: "desk_item:z1", kind: "task", title: "Closed", body: "x", author: "claude-code", to: "astra", status: "closed", replies: [] },
        ].filter((r) => r.to === b.agent) as T[];
      }
      throw new Error("unexpected query: " + sql);
    }
  }
  const standing = { memories: [], desk: [], standing: true, key: "astra-desk" };
  it("gives the feed to a standing scope only, and the feed has no bodies, replies or attachments", async () => {
    const db = new Db();
    const out = await keyEvents(db, { op: "feed", agent: "astra", scope: standing });
    expect(out.items).toEqual([{ id: "desk_item:a1", kind: "review", title: "For astra", author: "claude-code", status: "open", replies: 1, lastReplyAuthor: "claude-code" }]);
    expect(JSON.stringify(out)).not.toMatch(/SECRET|memory:x/);
    for (const scope of [{ memories: [], desk: ["desk_item:a1"] }, { standing: "true" }, null, "standing", undefined]) {
      expect(await keyEvents(db, { op: "feed", agent: "astra", scope })).toEqual({ ok: false, error: "not a standing key" });
    }
    expect(await keyEvents(db, { op: "feed", agent: "", scope: standing })).toMatchObject({ ok: false });
  });
  it("records a delivery under the key's name, and only for a real desk item id", async () => {
    const db = new Db();
    expect(await keyEvents(db, { op: "record", agent: "astra", scope: standing, item: "desk_item:a1" })).toEqual({ ok: true });
    expect(db.log).toEqual([{ key: "astra-desk", agent: "astra", tool: "event", action: "deliver", target: "desk_item:a1", outcome: "allowed", returned: ["desk_item:a1"] }]);
    expect(await keyEvents(db, { op: "record", agent: "astra", scope: standing, item: "anything" })).toMatchObject({ ok: false });
    expect(await keyEvents(db, { op: "record", agent: "astra", scope: { memories: [] }, item: "desk_item:a1" })).toMatchObject({ ok: false });
    expect(await keyEvents(db, { op: "erase", agent: "astra", scope: standing })).toMatchObject({ ok: false });
    expect(db.log).toHaveLength(1);
  });
  it("the hub asks for the feed under the subscribed key itself", async () => {
    const h = hub(); await sub(h); await h.tick();
    expect(feedScopes).toEqual(["astra-desk"]);
  });
});

describe("where the gateway will post", () => {
  it("never to a private, local or reserved address", async () => {
    for (const ip of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "::1", "::", "fe80::1", "fd00::1", "fc00::1", "::ffff:10.0.0.1", "::ffff:127.0.0.1", "not-an-ip"]) expect(isPrivateAddress(ip), ip).toBe(true);
    for (const ip of ["8.8.8.8", "172.32.0.1", "104.18.0.1", "2606:4700::1111", "::ffff:8.8.8.8"]) expect(isPrivateAddress(ip), ip).toBe(false);
    await expect(safePost("http://example.com/x", {}, "{}")).rejects.toThrow(/https/);
    await expect(safePost("https://127.0.0.1:19780/owner", {}, "{}")).rejects.toThrow(/not a public address/);
    await expect(safePost("https://[::1]/x", {}, "{}")).rejects.toThrow(/not a public address/);
    await expect(safePost("https://169.254.169.254/latest/meta-data", {}, "{}")).rejects.toThrow(/not a public address/);
    await expect(safePost("https://localhost/x", {}, "{}")).rejects.toThrow(/not a public address/);
  });
});

describe("events over the gateway's own HTTP", () => {
  let server: HttpServer, base: string, auth: GatewayAuth, gdir: string, calls: string[];
  beforeEach(async () => {
    gdir = mkdtempSync(join(tmpdir(), "sould-events-gw-")); calls = [];
    auth = new GatewayAuth(gdir);
    auth.issueKey("astra-desk", "astra", { memories: [], desk: [], standing: true }, "owner_approval:a1");
    auth.issueKey("astra-plain", "astra", { memories: ["memory:test1"], desk: [] }, "owner_approval:a2");
    const call = (async (method: string, params: Record<string, unknown>) => {
      calls.push(`${method}:${String(params.op ?? "")}`);
      if (method === "key.events") return params.op === "feed" ? { ok: true, items: [item()] } : { ok: true };
      return { content: [{ type: "text", text: "ok" }], recorded: true };
    }) as unknown as DaemonCall;
    const events = makeEventHub(gdir, auth, call, async (url, headers, body) => { posts.push({ url, headers, body }); return echo(url, body); });
    const app = buildApp({ auth, call, issuer: new URL("http://127.0.0.1"), port: 0, events });
    await new Promise<void>((r) => { server = app.listen(0, "127.0.0.1", () => r()); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    (server as unknown as { hub: EventHub }).hub = events;
  });
  afterEach(async () => { await new Promise((r) => server.close(r)); rmSync(gdir, { recursive: true, force: true }); });
  let held: Record<string, string> = {};
  beforeEach(() => { held = {}; }); // each test has fresh keys
  const rpc = async (key: string, method: string, params: unknown = {}) => {
    held[key] ??= readFileSync(auth.bearerFile(key), "utf8"); // kept, so a revoked key can still be tried
    const r = await fetch(`${base}/mcp`, { method: "POST", headers: { authorization: held[key]!, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    return { status: r.status, json: r.status === 200 ? (await r.json()) as { result?: Record<string, unknown>; error?: { code: number; message: string } } : {} };
  };
  const init = { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } };
  const subArgs = { name: EVENT_NAME, arguments: {}, delivery: { mode: "webhook", url: URL1, secret: SECRET }, cursor: null };

  it("advertises events to a standing key and to no other", async () => {
    expect(((await rpc("astra-desk", "initialize", init)).json.result!.capabilities as object)).toHaveProperty("events");
    expect(((await rpc("astra-plain", "initialize", init)).json.result!.capabilities as object)).not.toHaveProperty("events");
    expect(((await rpc("astra-desk", "events/list")).json.result!.events as unknown[])).toHaveLength(1);
    expect(((await rpc("astra-plain", "events/list")).json.result!.events as unknown[])).toHaveLength(0);
  });
  it("subscribes a standing key, refuses a plain one with an error, and delivers through the daemon's feed and record", async () => {
    const refused = await rpc("astra-plain", "events/subscribe", subArgs);
    expect(JSON.stringify(refused)).toContain(String(E_FORBIDDEN));
    expect(refused.json.error?.code).toBe(E_FORBIDDEN);
    const s = await rpc("astra-desk", "events/subscribe", subArgs);
    expect(s.json.result).toMatchObject({ cursor: null, truncated: false });
    expect(String(s.json.result!.id)).toMatch(/^sub_/);
    const hubNow = (server as unknown as { hub: EventHub }).hub;
    expect(await hubNow.tick()).toMatchObject({ sent: 1 });
    expect(calls).toEqual(["key.events:feed", "key.events:record"]);
    expect(events()).toHaveLength(1);
    // revoked the way the command line does it: the subscription dies with the key
    new GatewayAuth(gdir).revokeKey("astra-desk");
    expect((await rpc("astra-desk", "events/list")).status).toBe(401);
    expect(await hubNow.tick()).toMatchObject({ sent: 0, dropped: 1 });
    expect((await rpc("astra-plain", "events/unsubscribe", subArgs)).json.result).toEqual({});
  });
});

describe("the request log", () => {
  it("shows method names and nothing from the body", async () => {
    const { requestMethods } = await import("../src/gateway/index.js");
    expect(requestMethods({ method: "events/subscribe", params: { delivery: { secret: "whsec_private" } } })).toBe("events/subscribe");
    expect(requestMethods([{ method: "tools/list" }, { method: "tools/call", params: { arguments: { body: "private text" } } }])).toBe("tools/list, tools/call");
    expect(requestMethods({ method: "tools/call\nforged line: key astra-desk" })).toBe("?");
    expect(requestMethods({ method: { secret: "x" } })).toBe("?");
    expect(requestMethods(undefined)).toBe("?");
  });
});

describe("a refusal is never counted as a delivery (found by Astra on 0.15.1)", () => {
  const refuse413 = (u: string, body: string): WebhookResult => body.includes('"verification"') ? echo(u, body) : { status: 413, body: "" };
  it("a receiver that answers 413 is not retried and not counted as sent", async () => {
    answer = refuse413;
    const h = hub(); await sub(h);
    expect(await h.tick()).toEqual({ sent: 0, failed: 0, dropped: 0, refused: 1 });
    expect(events()).toHaveLength(1);
    expect(logs.join("\n")).toMatch(/refused for good and was not delivered/);
    // terminal: later passes, and a restart, send nothing more for it
    expect(await h.tick()).toEqual({ sent: 0, failed: 0, dropped: 0, refused: 0 });
    expect(await hub().tick()).toEqual({ sent: 0, failed: 0, dropped: 0, refused: 0 });
    expect(events()).toHaveLength(1);
    // and it did not use up the hourly allowance a real delivery uses
    const f = JSON.parse(readFileSync(join(dir, "subscriptions.json"), "utf8")) as { times: Record<string, number[]> };
    expect(f.times["astra-desk"] ?? []).toHaveLength(0);
  });
  it("an event too large to send is refused here, never posted, and not counted as sent", async () => {
    const h = hub(); await sub(h);
    bodyLimit = 50;
    expect(await h.tick()).toEqual({ sent: 0, failed: 0, dropped: 0, refused: 1 });
    expect(events()).toHaveLength(0);
    expect(await h.tick()).toEqual({ sent: 0, failed: 0, dropped: 0, refused: 0 });
  });
  it("a 2xx is still a delivery, and one receiver's 413 does not cancel another's 2xx or stop its retry", async () => {
    const h = hub(); await sub(h, URL1); await sub(h, URL2);
    answer = (u, body) => body.includes('"verification"') ? echo(u, body) : u === URL1 ? { status: 413, body: "" } : { status: 204, body: "" };
    expect(await h.tick()).toEqual({ sent: 1, failed: 0, dropped: 0, refused: 0 });
    feed = [item({ id: "desk_item:b2" })];
    answer = (u, body) => body.includes('"verification"') ? echo(u, body) : u === URL1 ? { status: 413, body: "" } : { status: 503, body: "" };
    expect(await h.tick()).toEqual({ sent: 0, failed: 1, dropped: 0, refused: 0 });
    answer = (u, body) => u === URL1 ? { status: 413, body: "" } : { status: 200, body: "" };
    expect(await h.tick()).toEqual({ sent: 1, failed: 0, dropped: 0, refused: 0 });
  });
});

describe("reminders for a wake-up that was accepted and never answered (2026-12-13)", () => {
  const ids = () => events().map((p) => (JSON.parse(p.body) as { eventId: string }).eventId);
  const MIN = 60_000;
  it("sends the event again after ten minutes, twice at most, each ten minutes apart", async () => {
    const h = hub(); await sub(h);
    await h.tick();
    expect(ids()).toEqual(["evt_a1_0"]);
    now += 9 * MIN; await h.tick();
    expect(ids()).toEqual(["evt_a1_0"]);
    now += 2 * MIN; await h.tick();
    expect(ids()).toEqual(["evt_a1_0", "evt_a1_0_n1"]);
    expect((JSON.parse(events()[1]!.body) as { data: { reason: string } }).data.reason).toBe("reminder");
    now += 5 * MIN; await h.tick();
    expect(ids()).toHaveLength(2);
    now += 6 * MIN; await h.tick();
    expect(ids()).toEqual(["evt_a1_0", "evt_a1_0_n1", "evt_a1_0_n2"]);
    now += 60 * MIN; await h.tick(); await h.tick();
    expect(ids()).toHaveLength(3);
    expect(records).toHaveLength(3);
  });
  it("an answer ends the reminders", async () => {
    const h = hub(); await sub(h);
    await h.tick();
    feed = [item({ replies: 1, lastReplyAuthor: "astra" })];
    now += 30 * MIN; await h.tick();
    expect(ids()).toEqual(["evt_a1_0"]);
  });
  it("a note, an agreed item and a closed item are not reminded", async () => {
    for (const over of [{ kind: "note" }, { status: "agreed" }, { status: "closed" }] as Array<Partial<FeedItem>>) {
      posts = []; rmSync(dir, { recursive: true, force: true }); dir = mkdtempSync(join(tmpdir(), "sould-events-"));
      const h = hub(); await sub(h);
      feed = [item()]; await h.tick();
      feed = [item(over)]; now += 30 * MIN; await h.tick();
      expect(ids()).toEqual(["evt_a1_0"]);
    }
  });
  it("an event sent before times were kept starts its clock when first seen, not at once", async () => {
    const h = hub(); await sub(h);
    await h.tick();
    const path = join(dir, "subscriptions.json");
    const f = JSON.parse(readFileSync(path, "utf8")) as { sentAt?: unknown }; delete f.sentAt; writeFileSync(path, JSON.stringify(f));
    now += 30 * MIN; await h.tick();
    expect(ids()).toEqual(["evt_a1_0"]);
    now += 11 * MIN; await h.tick();
    expect(ids()).toEqual(["evt_a1_0", "evt_a1_0_n1"]);
  });
  it("a reminder counts toward the hourly ceiling and is on the record before it is sent", async () => {
    const h = hub(); await sub(h);
    await h.tick(); order = [];
    now += 11 * MIN; await h.tick();
    expect(order).toEqual(["record", "post"]);
  });
});
