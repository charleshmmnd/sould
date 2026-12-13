/**
 * Sould 1.0, the newer MCP revision (2026-07-28) on the gateway: server/discover and the stateless
 * requests that follow it. Each test is a way switching it on could open something the older path
 * keeps shut, or break the older path that already works.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import type { Server as HttpServer } from "node:http";
import { GatewayAuth } from "../src/gateway/auth.js";
import { buildApp, makeEventHub, type DaemonCall } from "../src/gateway/index.js";
import { isModern, modernAnswer, MODERN_VERSION, E_METHOD, E_VERSION } from "../src/gateway/modern.js";
import { E_FORBIDDEN, EVENT_NAME } from "../src/gateway/events.js";
import { UNRECORDED } from "../src/engine/access-log.js";

const META = { "io.modelcontextprotocol/protocolVersion": MODERN_VERSION, "io.modelcontextprotocol/clientInfo": { name: "t", version: "1" }, "io.modelcontextprotocol/clientCapabilities": {} };
const SECRET = "whsec_" + Buffer.alloc(32, 7).toString("base64");

let server: HttpServer, base: string, auth: GatewayAuth, dir: string, calls: Array<{ method: string; params: Record<string, unknown> }>, recorded: boolean;
const start = async (modern: boolean) => {
  dir = mkdtempSync(join(tmpdir(), "sould-modern-")); calls = []; recorded = true;
  auth = new GatewayAuth(dir);
  auth.issueKey("astra-desk", "astra", { memories: [], desk: [], standing: true }, "owner_approval:a1");
  auth.issueKey("astra-plain", "astra", { memories: ["memory:test1"], desk: [] }, "owner_approval:a2");
  const call = (async (method: string, params: Record<string, unknown>) => {
    calls.push({ method, params });
    if (method === "key.events") return { ok: true, items: [] };
    return recorded ? { content: [{ type: "text", text: "from the daemon" }], recorded: true } : { content: [{ type: "text", text: "from an old daemon" }] };
  }) as unknown as DaemonCall;
  const events = makeEventHub(dir, auth, call, async (_u, _h, body) => { const b = JSON.parse(body) as { challenge?: string }; return { status: 200, body: JSON.stringify({ challenge: b.challenge }) }; });
  const app = buildApp({ auth, call, issuer: new URL("http://127.0.0.1"), port: 0, events, modern });
  await new Promise<void>((r) => { server = app.listen(0, "127.0.0.1", () => r()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};
afterEach(async () => { await new Promise((r) => server.close(r)); rmSync(dir, { recursive: true, force: true }); });

type Out = { status: number; json: { result?: Record<string, unknown>; error?: { code: number; message: string; data?: unknown } } };
const post = async (key: string | null, body: unknown, headers: Record<string, string> = {}): Promise<Out> => {
  const h: Record<string, string> = { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers };
  if (key) h.authorization = readFileSync(auth.bearerFile(key), "utf8");
  const r = await fetch(`${base}/mcp`, { method: "POST", headers: h, body: JSON.stringify(body) });
  const t = await r.text();
  let json: Out["json"] = {}; try { json = JSON.parse(t) as Out["json"]; } catch { /* no body */ }
  return { status: r.status, json };
};
const ask = (key: string | null, method: string, params: Record<string, unknown> = {}) =>
  post(key, { jsonrpc: "2.0", id: "q1", method, params: { ...params, _meta: META } }, { "mcp-protocol-version": MODERN_VERSION, "mcp-method": method });
const legacy = (key: string, method: string, params: unknown = {}) => post(key, { jsonrpc: "2.0", id: 1, method, params });
const init = { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } };

describe("switched off, nothing changes", () => {
  beforeEach(() => start(false));
  it("server/discover is still not found, and a 2026-07-28 request is still turned away", async () => {
    const d = await legacy("astra-desk", "server/discover");
    expect(d.json.error?.message).toMatch(/Method not found/);
    expect((await ask("astra-desk", "tools/list")).status).toBe(400);
    expect((await ask("astra-desk", "server/discover")).json.result).toBeUndefined();
    expect(((await legacy("astra-desk", "initialize", init)).json.result!.capabilities as object)).toHaveProperty("events");
    expect(calls).toEqual([]);
  });
});

describe("switched on", () => {
  beforeEach(() => start(true));

  it("needs the same sign-in as everything else", async () => {
    expect((await ask(null, "server/discover")).status).toBe(401);
    const bearer = readFileSync(auth.bearerFile("astra-desk"), "utf8");
    new GatewayAuth(dir).revokeKey("astra-desk");
    const r = await fetch(`${base}/mcp`, { method: "POST", headers: { authorization: bearer, "content-type": "application/json", "mcp-protocol-version": MODERN_VERSION }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "server/discover", params: { _meta: META } }) });
    expect(r.status).toBe(401);
  });

  it("discover offers events to a standing key only, and says the answer is private to the asker", async () => {
    const d = (await ask("astra-desk", "server/discover")).json.result!;
    expect(d).toMatchObject({ resultType: "complete", supportedVersions: [MODERN_VERSION], capabilities: { tools: {}, events: {} }, cacheScope: "private" });
    expect((d._meta as Record<string, unknown>)["io.modelcontextprotocol/serverInfo"]).toMatchObject({ name: "sould" });
    const p = (await ask("astra-plain", "server/discover")).json.result!;
    expect(p.capabilities).toEqual({ tools: {} });
    // the discover question is answered even when it arrives with no version header or meta at all
    expect((await legacy("astra-desk", "server/discover")).json.result).toMatchObject({ supportedVersions: [MODERN_VERSION] });
  });

  it("lists only the two tools a key may use", async () => {
    const r = (await ask("astra-desk", "tools/list")).json.result!;
    expect((r.tools as Array<{ name: string }>).map((t) => t.name).sort()).toEqual(["desk", "recall"]);
    expect(r).toMatchObject({ resultType: "complete", cacheScope: "private" });
  });

  it("a tool call still goes to the daemon under the key's scope, and a refused tool still goes on the record", async () => {
    const ok = await ask("astra-desk", "tools/call", { name: "desk", arguments: { action: "list" } });
    expect(ok.json.result).toMatchObject({ resultType: "complete", content: [{ type: "text", text: "from the daemon" }] });
    const sent = calls.at(-1)!;
    expect(sent.params.agent).toBe("astra");
    expect(sent.params.scope).toMatchObject({ standing: true, key: "astra-desk" });
    calls = [];
    const no = await ask("astra-desk", "tools/call", { name: "record_finding", arguments: { text: "x" } });
    expect(JSON.stringify(no.json.result)).toContain("does not include the record_finding tool");
    expect(calls.map((c) => c.method)).toEqual(["key.refused"]);
    expect((await ask("astra-desk", "tools/call", { arguments: {} })).status).toBe(400);
  });

  it("holds back an answer the daemon did not record", async () => {
    recorded = false;
    const r = await ask("astra-desk", "tools/call", { name: "recall", arguments: { query: "x" } });
    expect(JSON.stringify(r.json.result)).toContain(UNRECORDED);
    expect(JSON.stringify(r.json.result)).not.toContain("old daemon");
  });

  it("events follow the same rules: listed and subscribed for a standing key, refused for a plain one", async () => {
    expect(((await ask("astra-desk", "events/list")).json.result!.events as unknown[])).toHaveLength(1);
    expect(((await ask("astra-plain", "events/list")).json.result!.events as unknown[])).toHaveLength(0);
    const sub = { name: EVENT_NAME, arguments: {}, delivery: { mode: "webhook", url: "https://hooks.example.com/a", secret: SECRET }, cursor: null };
    const refused = await ask("astra-plain", "events/subscribe", sub);
    expect(refused.json.error?.code).toBe(E_FORBIDDEN);
    const s = await ask("astra-desk", "events/subscribe", sub);
    expect(String(s.json.result!.id)).toMatch(/^sub_/);
    expect(s.json.result).toMatchObject({ resultType: "complete" });
    expect((await ask("astra-desk", "events/unsubscribe", { name: EVENT_NAME, arguments: {}, delivery: { mode: "webhook", url: "https://hooks.example.com/a" } })).status).toBe(200);
  });

  it("the older handshake still works beside it", async () => {
    expect(((await legacy("astra-desk", "initialize", init)).json.result!.capabilities as object)).toHaveProperty("events");
    expect(((await legacy("astra-desk", "tools/list")).json.result!.tools as unknown[])).toHaveLength(2);
    expect(JSON.stringify((await legacy("astra-desk", "tools/call", { name: "desk", arguments: { action: "list" } })).json.result)).toContain("from the daemon");
  });

  it("answers what it does not know plainly", async () => {
    const m = await ask("astra-desk", "resources/list");
    expect([m.status, m.json.error?.code]).toEqual([404, E_METHOD]);
    const v = await post("astra-desk", { jsonrpc: "2.0", id: 2, method: "tools/list", params: { _meta: { ...META, "io.modelcontextprotocol/protocolVersion": "2027-01-01" } } }, { "mcp-protocol-version": MODERN_VERSION });
    expect([v.status, v.json.error?.code]).toEqual([400, E_VERSION]);
    const n = await post("astra-desk", { jsonrpc: "2.0", method: "notifications/initialized", params: { _meta: META } }, { "mcp-protocol-version": MODERN_VERSION });
    expect(n.status).toBe(202);
    const b = await post("astra-desk", [{ jsonrpc: "2.0", id: 1, method: "server/discover" }], { "mcp-protocol-version": MODERN_VERSION });
    expect(b.json.result).toBeUndefined();
  });
});

describe("telling the two revisions apart", () => {
  beforeEach(() => start(false));
  it("by the discover question, the header or the meta, and by nothing else", () => {
    expect(isModern({ method: "server/discover" }, {})).toBe(true);
    expect(isModern({ method: "tools/list" }, { "mcp-protocol-version": MODERN_VERSION })).toBe(true);
    expect(isModern({ method: "tools/list", params: { _meta: META } }, {})).toBe(true);
    expect(isModern({ method: "tools/list" }, { "mcp-protocol-version": "2025-06-18" })).toBe(false);
    expect(isModern({ method: "initialize", params: { protocolVersion: "2025-03-26" } }, {})).toBe(false);
    expect(isModern([{ method: "server/discover" }], {})).toBe(false);
    expect(isModern(null, {})).toBe(false);
  });
  it("an error that is not a refusal is not swallowed", async () => {
    const ctx = { version: "0", offersEvents: false, tools: () => [], callTool: async () => { throw new Error("daemon gone"); }, events: {} as never };
    await expect(modernAnswer({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "desk" } }, ctx)).rejects.toThrow("daemon gone");
  });
});
