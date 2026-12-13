/**
 * Sould 1.0 gateway: the sign-in a remote model goes through, run for real over HTTP against
 * a stand-in daemon. Covers the whole path an app like ChatGPT takes (register, owner
 * approval, token, tool list, tool call) and the ways it must fail.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import type { Server as HttpServer } from "node:http";
import { GatewayAuth, remoteAgentName, escapeHtml } from "../src/gateway/auth.js";
import { OwnerKey, MAX_BAD_TRIES, approvalRequest, approvalRead, approvalList } from "../src/engine/owner.js";
import { handleOwnerPage, setOwnerKeyForTests } from "../src/tools/owner.js";
import { FakeOwnerStore } from "./helpers/fake-owner-store.js";
import type { GlobalPluginState, SessionState } from "../src/engine/state.js";
import { buildApp, forwardToolCall, gatewayTools, versionAtLeast, MIN_DAEMON_VERSION, type DaemonCall } from "../src/gateway/index.js";

describe("small rules", () => {
  it("a remote app can never take a local agent's name", () => {
    expect(remoteAgentName("Astra")).toBe("astra");
    for (const bad of ["claude-code", "codex", "CODEX", "", "unknown", 7, undefined]) expect(remoteAgentName(bad)).toBe("");
  });
  it("offers five tools, and only recall is marked read-only", () => {
    const tools = gatewayTools();
    expect(tools.map((t) => t.name).sort()).toEqual(["desk", "import_memories", "owner_approval", "recall", "record_finding", "supersede"]);
    expect(tools.filter((t) => (t.annotations as { readOnlyHint: boolean }).readOnlyHint).map((t) => t.name)).toEqual(["recall"]);
  });
  it("compares daemon versions", () => {
    expect(MIN_DAEMON_VERSION).toMatch(/^0\.14\.\d+$/);
    expect(versionAtLeast(MIN_DAEMON_VERSION, MIN_DAEMON_VERSION)).toBe(true);
    expect(versionAtLeast("2.3.4", MIN_DAEMON_VERSION)).toBe(true);
    expect(versionAtLeast("0.11.9", MIN_DAEMON_VERSION)).toBe(false);
    expect(versionAtLeast("0.10.18", MIN_DAEMON_VERSION)).toBe(false);
  });
  it("refuses a tool outside the five before the daemon is asked, and a call with no agent", async () => {
    const seen: string[] = [];
    const call: DaemonCall = async (m) => { seen.push(m); return { content: [{ type: "text", text: "ok" }] }; };
    expect((await forwardToolCall(call, "astra", "s", "introspect", {})).content[0]!.text).toContain("not offered");
    expect((await forwardToolCall(call, "astra", "s", "core_memory", {})).content[0]!.text).toContain("not offered");
    expect((await forwardToolCall(call, "codex", "s", "recall", {})).content[0]!.text).toContain("no usable agent name");
    expect(seen).toEqual([]);
    await forwardToolCall(call, "astra", "s", "recall", { query: "x" });
    expect(seen).toEqual(["tool.recall"]);
  });
  it("escapes what an app says about itself", () => {
    expect(escapeHtml(`<script>"x"&'y'</script>`)).toBe("&lt;script&gt;&quot;x&quot;&amp;&#39;y&#39;&lt;/script&gt;");
  });
});

describe("the whole sign-in, over HTTP", () => {
  let dir: string;
  let ownerKeyDir: string;
  let ownerStore: FakeOwnerStore;
  let auth: GatewayAuth;
  let http: HttpServer;
  let base: string;
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const redirect = "https://chatgpt.example/connector/callback";

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "sould-gw-"));
    auth = new GatewayAuth(dir);
    // The owner page's calls go to the real handler over an in-memory store, so the passphrase
    // is checked by the same code the daemon runs. Every other call gets a stand-in answer.
    ownerStore = new FakeOwnerStore();
    ownerKeyDir = mkdtempSync(join(tmpdir(), "sould-gw-owner-"));
    setOwnerKeyForTests(new OwnerKey(ownerKeyDir));
    const call: DaemonCall = async (method, params) => {
      if (method === "owner.page") return (await handleOwnerPage({ store: ownerStore } as unknown as GlobalPluginState, {} as SessionState, (params as { args: Record<string, unknown> }).args)) as never;
      calls.push({ method, params }); return { content: [{ type: "text", text: `daemon answered ${method}` }], ...(params.scope ? { recorded: true } : {}) } as never;
    };
    // Port 0: the system picks a free one, then the app is rebuilt with the right issuer.
    const probe = buildApp({ auth, call, issuer: new URL("http://127.0.0.1:1"), port: 0 }).listen(0, "127.0.0.1");
    await new Promise((r) => probe.once("listening", r));
    const port = (probe.address() as AddressInfo).port;
    await new Promise((r) => probe.close(r));
    base = `http://127.0.0.1:${port}`;
    http = buildApp({ auth, call, issuer: new URL(base), port }).listen(port, "127.0.0.1");
    await new Promise((r) => http.once("listening", r));
  });
  afterAll(async () => { await new Promise((r) => http.close(r)); rmSync(dir, { recursive: true, force: true }); rmSync(ownerKeyDir, { recursive: true, force: true }); setOwnerKeyForTests(null); });
  const PASS = "blue heron at low tide";
  const form = (path: string, body: Record<string, string>) => fetch(`${base}${path}`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(body) });

  const ownerCode = () => readFileSync(join(dir, "owner-code"), "utf8").trim();
  const rpc = (token: string | null, body: unknown) => fetch(`${base}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  async function register() {
    const r = await fetch(`${base}/register`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "ChatGPT <test>", redirect_uris: [redirect], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }) });
    expect(r.status).toBe(201);
    return (await r.json()) as { client_id: string };
  }
  async function askApproval(clientId: string, challenge: string) {
    const q = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: redirect, code_challenge: challenge, code_challenge_method: "S256", state: "st-1" });
    const r = await fetch(`${base}/authorize?${q}`, { redirect: "manual" });
    const html = await r.text();
    return { status: r.status, html, request: html.match(/name="request" value="([^"]+)"/)?.[1] ?? "" };
  }
  const approve = (request: string, passphrase: string, agent = "astra") => fetch(`${base}/approve`, {
    method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ request, passphrase, agent }),
  });
  const pkce = () => { const verifier = randomBytes(32).toString("base64url"); return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") }; };
  const tokenCall = (form: Record<string, string>) => fetch(`${base}/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(form) });

  it("keeps the approval code in a file only the owner can read", () => {
    expect(ownerCode().length).toBeGreaterThanOrEqual(20);
    // Windows has no owner/group/other mode bits; there the file is protected by the
    // profile folder's own permissions, so the mode is only checked where it exists.
    if (process.platform !== "win32") expect(statSync(join(dir, "owner-code")).mode & 0o077).toBe(0);
  });

  it("publishes the discovery documents an app looks for", async () => {
    const meta = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json() as Record<string, unknown>;
    expect(meta.code_challenge_methods_supported).toContain("S256");
    expect(String(meta.registration_endpoint)).toBe(`${base}/register`);
    const res = await (await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)).json() as Record<string, unknown>;
    expect(res.resource).toBe(`${base}/mcp`);
  });

  it("serves nothing without a token, and says where to sign in", async () => {
    const r = await rpc(null, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(r.status).toBe(401);
    expect(r.headers.get("www-authenticate")).toContain("oauth-protected-resource");
    expect((await rpc("made-up-token", { jsonrpc: "2.0", id: 1, method: "tools/list" })).status).toBe(401);
    expect(calls).toEqual([]);
  });

  it("the owner page: first set-up needs the code from his own computer, then only the passphrase opens it", async () => {
    const first = await (await fetch(`${base}/owner`)).text();
    expect(first).toContain("Set your owner passphrase");
    expect(first).not.toContain(ownerCode());
    // nothing can be approved before a passphrase exists
    const { client_id } = await register();
    const early = await askApproval(client_id, pkce().challenge);
    expect((await approve(early.request, ownerCode())).status).toBe(400);
    // set-up: a wrong code, then mismatched passphrases, then the real thing
    expect((await form("/owner/setup", { code: "not-the-code", next: PASS, again: PASS })).status).toBe(400);
    expect((await form("/owner/setup", { code: ownerCode(), next: PASS, again: PASS + "x" })).status).toBe(400);
    expect((await form("/owner/setup", { code: ownerCode(), next: "short", again: "short" })).status).toBe(400);
    const set = await form("/owner/setup", { code: ownerCode(), next: PASS, again: PASS });
    expect(set.status).toBe(200);
    expect(await set.text()).toContain("Passphrase set");
    // a second set-up is refused, even with the code
    expect((await form("/owner/setup", { code: ownerCode(), next: "another passphrase", again: "another passphrase" })).status).toBe(400);
    expect(await (await fetch(`${base}/owner`)).text()).not.toContain("Set your owner passphrase");
  });

  it("the owner page: nothing is listed before the passphrase, and he approves or denies what he reads", async () => {
    const ask = await approvalRequest(ownerStore, "codex", { kind: "confirm_memory", text: "Charles said <b>publish</b> the snowman book on Friday.", note: "From this morning." });
    const other = await approvalRequest(ownerStore, "claude-code", { kind: "privacy_apply", classes: ["business"] });
    expect(await (await fetch(`${base}/owner`)).text()).not.toContain("snowman");
    const shut = await form("/owner/open", { passphrase: "not his passphrase" });
    expect(shut.status).toBe(401);
    expect(await shut.text()).not.toContain("snowman");
    const open = await form("/owner/open", { passphrase: PASS });
    const html = await open.text();
    expect(open.status).toBe(200);
    expect(html).toContain("Charles said &lt;b&gt;publish&lt;/b&gt; the snowman book on Friday.");
    expect(html).toContain("codex asks you to approve this");
    expect(html).not.toContain(PASS);
    const s = html.match(/name="s" value="([^"]+)"/)![1]!;
    // a made-up page handle decides nothing
    expect((await form("/owner/decide", { s: "made-up", id: ask.id, decision: "approve" })).status).toBe(401);
    expect((await approvalRead(ownerStore, ask.id)).status).toBe("pending");
    expect(await (await form("/owner/decide", { s, id: ask.id, decision: "approve" })).text()).toContain("Approved.");
    expect(await (await form("/owner/decide", { s, id: other.id, decision: "deny" })).text()).toContain("Denied.");
    expect((await approvalRead(ownerStore, ask.id)).status).toBe("granted");
    expect((await approvalRead(ownerStore, other.id)).status).toBe("denied");
    // locking the page ends the handle
    await form("/owner/close", { s });
    expect((await form("/owner/decide", { s, id: ask.id, decision: "deny" })).status).toBe(401);
  });

  it("a wrong passphrase grants nothing, the old code file grants nothing, and a local agent name is refused", async () => {
    const { client_id } = await register();
    const { request, html, status } = await askApproval(client_id, pkce().challenge);
    expect(status).toBe(200);
    expect(html).toContain("ChatGPT &lt;test&gt;");
    expect(html).not.toContain(ownerCode());
    const wrong = await approve(request, "not-the-passphrase");
    expect(wrong.status).toBe(400);
    expect(wrong.headers.get("location")).toBeNull();
    // the code in the file every local agent can read no longer connects an app
    const byFile = await approve(request, ownerCode());
    expect(byFile.status).toBe(400);
    expect(byFile.headers.get("location")).toBeNull();
    const local = await approve(request, PASS, "claude-code");
    expect(local.status).toBe(400);
    expect(await local.text()).toContain("agent name cannot be used");
  });

  it("the full path: register, approve, token, list tools, call a tool as the approved name", async () => {
    const { client_id } = await register();
    const { verifier, challenge } = pkce();
    const { request } = await askApproval(client_id, challenge);
    const ok = await approve(request, PASS, "Astra");
    expect(ok.status).toBe(302);
    // the connection is on record as approved by the owner, for this app and this name
    const record = (await approvalList(ownerStore, "used")).find((a) => a.kind === "connect_app")!;
    expect(record.shown).toContain('"ChatGPT <test>');
    expect(record.shown).toContain('as the agent "astra"');
    const back = new URL(ok.headers.get("location")!);
    expect(back.origin + back.pathname).toBe(redirect);
    expect(back.searchParams.get("state")).toBe("st-1");
    const code = back.searchParams.get("code")!;

    // the wrong verifier buys nothing
    const bad = await tokenCall({ grant_type: "authorization_code", client_id, code, code_verifier: pkce().verifier, redirect_uri: redirect });
    expect(bad.status).toBe(400);

    const good = await tokenCall({ grant_type: "authorization_code", client_id, code, code_verifier: verifier, redirect_uri: redirect });
    expect(good.status).toBe(200);
    const tok = (await good.json()) as { access_token: string; refresh_token: string; expires_in: number };
    expect(tok.expires_in).toBe(3600);
    // a code works once
    expect((await tokenCall({ grant_type: "authorization_code", client_id, code, code_verifier: verifier, redirect_uri: redirect })).status).toBe(400);
    // only hashes are on disk
    const disk = readFileSync(join(dir, "tokens.json"), "utf8");
    expect(disk).not.toContain(tok.access_token);
    expect(disk).not.toContain(tok.refresh_token);

    const init = await rpc(tok.access_token, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
    expect(init.status).toBe(200);
    expect(((await init.json()) as { result: { serverInfo: { name: string } } }).result.serverInfo.name).toBe("sould");

    const list = (await (await rpc(tok.access_token, { jsonrpc: "2.0", id: 2, method: "tools/list" })).json()) as { result: { tools: Array<{ name: string }> } };
    expect(list.result.tools.map((t) => t.name).sort()).toEqual(["desk", "import_memories", "owner_approval", "recall", "record_finding", "supersede"]);

    const res = (await (await rpc(tok.access_token, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "recall", arguments: { query: "snowman book" } } })).json()) as { result: { content: Array<{ text: string }> } };
    expect(res.result.content[0]!.text).toBe("daemon answered tool.recall");
    const sent = calls.at(-1)!;
    expect(sent.params.agent).toBe("astra");
    expect(sent.params.args).toEqual({ query: "snowman book" });
    expect(String(sent.params.sessionId)).toMatch(/^gateway-astra-/);

    const before = calls.length;
    const refused = (await (await rpc(tok.access_token, { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "introspect", arguments: { action: "status" } } })).json()) as { result: { content: Array<{ text: string }> } };
    expect(refused.result.content[0]!.text).toContain("not offered");
    expect(calls.length).toBe(before);

    // refresh: the old refresh token is spent, the new access token works
    const ref = await tokenCall({ grant_type: "refresh_token", client_id, refresh_token: tok.refresh_token });
    expect(ref.status).toBe(200);
    const tok2 = (await ref.json()) as { access_token: string };
    expect((await tokenCall({ grant_type: "refresh_token", client_id, refresh_token: tok.refresh_token })).status).toBe(400);
    expect((await rpc(tok2.access_token, { jsonrpc: "2.0", id: 5, method: "tools/list" })).status).toBe(200);

    // a new gateway process on the same folder still knows the app (a new session keeps access)
    const again = new GatewayAuth(dir);
    expect(again.verify(tok2.access_token).extra.agent).toBe("astra");

    // the owner's off switch
    auth.revokeAll();
    expect((await rpc(tok2.access_token, { jsonrpc: "2.0", id: 6, method: "tools/list" })).status).toBe(401);
  });

  it("an access key over HTTP: two tools, its scope on every call, and dead the moment it is revoked", async () => {
    const scope = { memories: ["memory:test1"], desk: ["desk_item:t1"] };
    auth.issueKey("first-contact", "astra", scope, "owner_approval:a1");
    const value = readFileSync(auth.keyFile("first-contact"), "utf8").trim();
    const list = (await (await rpc(value, { jsonrpc: "2.0", id: 1, method: "tools/list" })).json()) as { result: { tools: Array<{ name: string }> } };
    expect(list.result.tools.map((t) => t.name).sort()).toEqual(["desk", "recall"]);
    await rpc(value, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "recall", arguments: { query: "everything about the family" } } });
    expect(calls.at(-1)!.params).toMatchObject({ agent: "astra", scope });
    const before = calls.length;
    const refused = (await (await rpc(value, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "record_finding", arguments: { finding_type: "fact", text: "The key tried to write a memory." } } })).json()) as { result: { content: Array<{ text: string }> } };
    expect(refused.result.content[0]!.text).toContain("does not include");
    // The refused attempt reached the daemon only to be recorded, never as a tool call.
    expect(calls.slice(before).map((c) => c.method)).toEqual(["key.refused"]);
    const afterRefusal = calls.length;
    // revoked the way the command line does it: another object over the same folder
    expect(new GatewayAuth(dir).revokeKey("first-contact")).toBe(true);
    expect((await rpc(value, { jsonrpc: "2.0", id: 4, method: "tools/list" })).status).toBe(401);
    expect((await rpc(value, { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "recall", arguments: { query: "x" } } })).status).toBe(401);
    expect(calls.length).toBe(afterRefusal);
  });

  it("the owner page is not served to a request that came through a proxy", async () => {
    expect((await fetch(`${base}/owner`)).status).toBe(200);
    expect((await fetch(`${base}/owner`, { headers: { "x-forwarded-for": "203.0.113.9" } })).status).toBe(404);
    expect((await form("/owner/open", { passphrase: PASS })).status).toBe(200);
    const viaProxy = await fetch(`${base}/owner/open`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": "203.0.113.9" }, body: new URLSearchParams({ passphrase: PASS }) });
    expect(viaProxy.status).toBe(404);
    expect(await viaProxy.text()).not.toContain("Waiting for your decision");
  });

  it("locks approval after repeated wrong passphrases, even for the right one", async () => {
    const { client_id } = await register();
    const { request } = await askApproval(client_id, pkce().challenge);
    for (let i = 0; i < MAX_BAD_TRIES; i++) expect((await approve(request, `wrong-${i}`)).status).toBe(400);
    const locked = await approve(request, PASS);
    expect(locked.status).toBe(400);
    expect(await locked.text()).toContain("locked");
  });
});
