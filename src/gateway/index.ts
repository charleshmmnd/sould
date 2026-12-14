#!/usr/bin/env node
/**
 * Sould gateway (1.0 shared memory): the door a model outside this machine comes through.
 *
 * ChatGPT can only add a tool server it reaches over HTTPS with an OAuth sign-in. This process
 * is that server. It holds no memory itself: every tool call is passed to the running Sould
 * daemon with the agent name the owner approved, and the daemon decides what that name may
 * read. Design rules:
 *
 *   - it listens on this machine only (127.0.0.1). Making it reachable from outside is a
 *     separate, deliberate step the owner takes (a tunnel or a proxy with a certificate), and
 *     then SOULD_GATEWAY_PUBLIC_URL must name the public address;
 *   - no tool is served without a token, and no token exists without the owner's approval,
 *     given with a passphrase only he knows (the owner page, /owner, is served here too);
 *   - it serves five tools and refuses the rest before the daemon is asked;
 *   - it refuses to start against a daemon too old to apply the access rules, because an old
 *     daemon would ignore the agent name and answer as if the owner were asking.
 *
 * Environment: SOULD_GATEWAY_PORT (default 19780), SOULD_GATEWAY_PUBLIC_URL (https address the
 * outside world uses, when exposed), SOULD_GATEWAY_DIR (default ~/.sould/gateway).
 */

import { UNRECORDED } from "../engine/access-log.js";
import { homedir } from "node:os";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from "@modelcontextprotocol/sdk/server/auth/router.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { InvalidGrantError, InvalidTokenError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { IpcClient } from "../mcp-client/ipc-client.js";
import { ensureDaemon } from "../mcp-client/daemon-spawn.js";
import { MCP_TOOLS, MCP_TO_IPC_METHOD } from "../shared/tool-defs.js";
import { RESTRICTED_AGENT_TOOLS, keyTools, type KeyScope } from "../engine/access.js";
import { log } from "../engine/log.js";
import { GatewayAuth, remoteAgentName, type AuthParams, type ClientInfo } from "./auth.js";
import { OwnerSessions, deskPage, lockPage, setupPage, type OwnerCall } from "./owner-page.js";
import { centerPage } from "./center-page.js";
import { z } from "zod";
import { McpError } from "@modelcontextprotocol/sdk/types.js";
import { isModern, modernAnswer } from "./modern.js";
import { EventHub, EventError, eventCatalog, safePost, E_FORBIDDEN, type FeedItem, type WebhookPost } from "./events.js";
import { Waker, makeRunner, wakeLog, wakeWaiting } from "./wake.js";
import type { LocalFeedItem } from "../engine/desk.js";
import { FILE_TOOL_NAME, FileGrants, fileTool, receiveFile, safeGet, type FileDeps } from "./files.js";

/** The first daemon version that applies per-agent access rules. */
// Written in parts so the release script's stale-version sweep does not read this floor as a missed bump.
export const MIN_DAEMON_VERSION = [0, 14, 0].join(".");
/** The installed package version, read from package.json so it never goes stale. */
export const GATEWAY_VERSION: string = (() => {
  try { return String(JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version); }
  catch { return "0.0.0"; }
})();

export function versionAtLeast(have: string, need: string): boolean {
  const a = have.split(".").map((n) => parseInt(n, 10) || 0);
  const b = need.split(".").map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  }
  return true;
}

/** The tools a signed-in remote agent is offered, with the hints ChatGPT reads. */
export function gatewayTools(scoped: boolean | KeyScope = false): Array<Record<string, unknown>> {
  const offered = scoped ? keyTools(scoped === true ? undefined : scoped) : RESTRICTED_AGENT_TOOLS;
  return MCP_TOOLS.filter((t) => offered.has(t.name)).map((t) => ({
    ...t,
    annotations: t.name === "recall"
      ? { readOnlyHint: true }
      : { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  }));
}

const PROXY_HEADERS = ["x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "forwarded", "x-real-ip", "cf-connecting-ip", "cf-ray", "cdn-loop", "via", "true-client-ip"];
/** True only for a request made straight from this computer to its loopback address. */
export function isLocalOnly(remote: string | undefined, headers: Record<string, string | string[] | undefined>): boolean {
  const from = (remote ?? "").replace(/^::ffff:/, "");
  if (from !== "127.0.0.1" && from !== "::1") return false;
  if (PROXY_HEADERS.some((h) => headers[h] !== undefined)) return false;
  const host = String(headers.host ?? "").toLowerCase().replace(/:\d+$/, "");
  return host === "127.0.0.1" || host === "localhost" || host === "[::1]";
}

export type DaemonCall = (method: string, params: Record<string, unknown>) => Promise<{ content: Array<{ type: "text"; text: string }> }>;

const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });

/** One tool call from a remote agent: checked here, then passed to the daemon under its name. */
export async function forwardToolCall(call: DaemonCall, agentRaw: unknown, sessionId: string, name: string, args: Record<string, unknown>, scope?: KeyScope) {
  const agent = remoteAgentName(agentRaw);
  if (!agent) return text("This sign-in carries no usable agent name. Ask the owner to approve the app again.");
  const method = MCP_TO_IPC_METHOD[name];
  if (scope) {
    // A call on an access key: two tools, and the daemon holds every read to the key's scope.
    // Anything else is refused here without running, and the attempt goes on the access record.
    if (!keyTools(scope).has(name) || !method) {
      try { await (call as unknown as (m: string, p: Record<string, unknown>) => Promise<unknown>)("key.refused", { agent, scope, tool: name, args: { action: args.action, id: args.id } }); } catch { /* the refusal stands either way */ }
      return { ...text(`This access key does not include the ${name} tool.`), isError: true };
    }
    // The daemon marks an answer it has written to the access record. An answer without the
    // mark (an older daemon took over, say) is not passed on.
    const out = await call(method, { sessionId, agent, model: "", args, scope }) as { content?: Array<{ type: "text"; text: string }>; recorded?: unknown };
    if (out?.recorded !== true || !Array.isArray(out.content)) return text(UNRECORDED);
    return { content: out.content };
  }
  if (!RESTRICTED_AGENT_TOOLS.has(name) || !method) return text(`The ${name} tool is not offered through the gateway.`);
  return call(method, { sessionId, agent, model: "", args });
}

export interface GatewayOpts { auth: GatewayAuth; call: DaemonCall; issuer: URL; port: number; allowedHosts?: string[]; events?: EventHub; modern?: boolean; files?: FileDeps; dir?: string }

const anyParams = z.record(z.string(), z.unknown()).optional();
const EventsListSchema = z.object({ method: z.literal("events/list"), params: anyParams });
const EventsSubscribeSchema = z.object({ method: z.literal("events/subscribe"), params: anyParams });
const EventsUnsubscribeSchema = z.object({ method: z.literal("events/unsubscribe"), params: anyParams });

/** What the file hand-over needs from the running gateway: its grants, the real download, and the daemon for the item check and the record. */
export function makeFileDeps(dir: string, call: DaemonCall, get = safeGet): FileDeps {
  const daemon = call as unknown as (m: string, p: Record<string, unknown>) => Promise<{ ok?: boolean; items?: FeedItem[]; error?: string }>;
  return {
    dir, grants: new FileGrants(dir), get,
    itemOpenFor: async (agent, scope, item) => {
      const out = await daemon("key.events", { op: "feed", agent, scope });
      return Boolean(out?.ok && (out.items ?? []).some((i) => i.id === item));
    },
    record: async (agent, scope, item, slot, outcome) => {
      const out = await daemon("key.events", { op: "file", agent, scope, item, slot, outcome });
      if (!out?.ok) throw new Error(out?.error ?? "no answer");
    },
    log: (m) => console.error(`[gateway] ${m}`),
  };
}

/** The hub the running gateway uses: its subscriptions live beside the keys, its feed and record come from the daemon. */
export function makeEventHub(dir: string, auth: GatewayAuth, call: DaemonCall, post: WebhookPost = safePost): EventHub {
  const daemon = call as unknown as (m: string, p: Record<string, unknown>) => Promise<{ ok?: boolean; items?: FeedItem[]; error?: string }>;
  const keyScope = (name: string) => { const k = auth.listKeys().find((r) => r.name === name); return k ? { agent: k.agent, scope: { ...k.scope, key: k.name } } : undefined; };
  return new EventHub(dir, {
    post, keyScope,
    feed: async (agent, scope) => {
      const out = await daemon("key.events", { op: "feed", agent, scope });
      if (!out?.ok) throw new Error(out?.error ?? "no answer");
      return out.items ?? [];
    },
    record: async (scope, agent, item) => {
      const out = await daemon("key.events", { op: "record", agent, scope, item });
      if (!out?.ok) throw new Error(out?.error ?? "no answer");
    },
    log: (m) => log.warn(`[gateway] ${m}`),
  });
}

/** The method names in a request body, for the log. Anything that is not a plain method name is shown as "?". */
export function requestMethods(body: unknown): string {
  const one = (b: unknown) => { const m = (b as { method?: unknown } | null)?.method; return typeof m === "string" && /^[A-Za-z0-9_\/.-]{1,60}$/.test(m) ? m : "?"; };
  return Array.isArray(body) ? body.slice(0, 20).map(one).join(", ") || "?" : one(body);
}

/**
 * What the gateway itself knows for the Command Center: its own version, whether the waker is
 * switched on and holding, and (with the owner's session) the waker's record and the list of
 * work committed but not live. Read from files on this computer at the moment of asking.
 */
export function centerLocal(dir: string | undefined, detail: boolean, daemonVersion: string, env: NodeJS.ProcessEnv = process.env, now = Date.now()): Record<string, unknown> {
  const out: Record<string, unknown> = { gateway: GATEWAY_VERSION, daemon: daemonVersion, wakerOn: env.SOULD_WAKE === "1", attended: false, waiting: 0 };
  if (!dir) return out;
  try { out.attended = now - statSync(join(dir, "claude-present")).mtimeMs < 120_000; } catch { /* no attended session has marked itself */ }
  try { const w = wakeWaiting(dir); out.waiting = w.length; if (detail) out.waitingList = w; } catch { /* no waiting list yet */ }
  if (!detail) return out;
  try { out.wakeLog = wakeLog(dir).slice(-14); } catch { out.wakeLog = []; }
  const file = env.SOULD_NOT_LIVE_FILE || join(homedir(), ".claude", "not-live.json");
  if (!existsSync(file)) out.notLive = null;
  else {
    try {
      const list = JSON.parse(readFileSync(file, "utf8")) as unknown;
      if (!Array.isArray(list)) throw new Error("it is not a list");
      out.notLive = list.slice(0, 40).map((e) => { const o = (e ?? {}) as Record<string, unknown>; return { what: String(o.what ?? "").slice(0, 600), ships: String(o.ships ?? "").slice(0, 600), since: String(o.since ?? "").slice(0, 40) }; });
    } catch (e) { out.notLive = { error: (e as Error).message.slice(0, 120) }; }
  }
  return out;
}

export function buildApp(opts: GatewayOpts) {
  const { auth, call, issuer } = opts;
  const ownerSessions = new OwnerSessions();
  const owner: OwnerCall = async (args) => (await (call as unknown as (m: string, p: Record<string, unknown>) => Promise<Record<string, unknown>>)("owner.page", { sessionId: "owner-page", args })) ?? { ok: false, error: "The daemon gave no answer." };
  const app = createMcpExpressApp({ host: "127.0.0.1", allowedHosts: opts.allowedHosts });
  if (opts.allowedHosts) app.set("trust proxy", 1);
  const mcpUrl = new URL("/mcp", issuer);

  const oauthError = <T>(make: () => T, Kind: typeof InvalidGrantError | typeof InvalidTokenError): T => {
    try { return make(); } catch (e) { throw new Kind((e as Error).message); }
  };
  const provider = {
    clientsStore: auth.clientsStore,
    async authorize(client: ClientInfo, params: AuthParams, res: { status(n: number): { type(t: string): { send(b: string): void } } }) {
      const id = auth.begin(client, params);
      res.status(200).type("html").send(auth.approvalPage(id));
    },
    async challengeForAuthorizationCode(client: ClientInfo, code: string) {
      return oauthError(() => auth.challengeFor(client.client_id, code), InvalidGrantError);
    },
    async exchangeAuthorizationCode(client: ClientInfo, code: string, _verifier?: string, redirectUri?: string) {
      return oauthError(() => auth.exchangeCode(client.client_id, code, redirectUri), InvalidGrantError);
    },
    async exchangeRefreshToken(client: ClientInfo, refresh: string) {
      return oauthError(() => auth.exchangeRefresh(client.client_id, refresh), InvalidGrantError);
    },
    async verifyAccessToken(tokenValue: string) {
      return oauthError(() => auth.verify(tokenValue), InvalidTokenError);
    },
    async revokeToken(_client: ClientInfo, request: { token: string }) { auth.revoke(request.token); },
  };

  app.use(mcpAuthRouter({
    provider: provider as never,
    issuerUrl: issuer,
    resourceServerUrl: mcpUrl,
    scopesSupported: ["memory"],
    resourceName: "Sould memory",
  }));

  // The owner's answer on the approval page.
  app.post("/approve", (await_urlencoded()), (req: { body?: Record<string, string> }, res: { status(n: number): { type(t: string): { send(b: string): void } }; redirect(code: number, to: string): void }) => {
    const b = req.body ?? {};
    const request = String(b.request ?? "");
    void (async () => {
      const what = auth.describePending(request, String(b.agent ?? ""));
      if ("error" in what) { res.status(400).type("html").send(auth.approvalPage(request, what.error)); return; }
      // The owner's passphrase is checked by the daemon, and the approval is recorded there.
      const ok = await owner({ op: "grant_now", kind: "connect_app", args: what, passphrase: String(b.passphrase ?? "") });
      if (!ok.ok) { res.status(400).type("html").send(auth.approvalPage(request, String(ok.error ?? "Not approved."))); return; }
      const out = auth.grant(request, what.agent);
      if ("redirect" in out) { res.redirect(302, out.redirect); return; }
      res.status(400).type("html").send(auth.approvalPage(request, out.error));
    })().catch((e) => { log.error(`[gateway] approve failed: ${(e as Error).message}`); res.status(500).type("html").send(auth.approvalPage(request, "Something went wrong. Nothing was approved.")); });
  });

  // ---- the owner page: set the passphrase, read what is waiting, approve or deny
  type Html = { status(n: number): { type(t: string): { send(b: string): void } } };
  type Form = { body?: Record<string, string> };
  const page = (res: Html, body: string, status = 200) => res.status(status).type("html").send(body);
  const fail = (res: Html) => (e: unknown) => { log.error(`[gateway] owner page failed: ${(e as Error).message}`); page(res, lockPage("Something went wrong. Nothing was changed."), 500); };
  const showDesk = async (res: Html, session: string, message = "", good = false) => {
    const data = await owner({ op: "open", passphrase: ownerSessions.pass(session) });
    if (!data.ok) { ownerSessions.end(session); page(res, lockPage(String(data.error ?? "Type your passphrase again.")), 401); return; }
    page(res, deskPage(session, data, message, good));
  };
  // The owner page is for the owner's own computer only. If this gateway is ever put behind a
  // tunnel or a proxy, a request that arrived through it is answered as if the page were not here.
  app.use("/owner", (req: { socket?: { remoteAddress?: string }; headers: Record<string, string | string[] | undefined> }, res: { status(n: number): { type(t: string): { send(b: string): void } } }, next: () => void) => {
    if (isLocalOnly(req.socket?.remoteAddress, req.headers)) { next(); return; }
    res.status(404).type("text").send("Not found");
  });
  app.get("/owner", (_req: unknown, res: Html) => {
    owner({ op: "state" }).then((st) => page(res, st.set ? lockPage() : setupPage(auth.ownerCodeFile))).catch(fail(res));
  });
  app.post("/owner/setup", (await_urlencoded()), (req: Form, res: Html) => {
    const b = req.body ?? {};
    void (async () => {
      const st = await owner({ op: "state" });
      if (st.set) { page(res, lockPage("A passphrase is already set."), 400); return; }
      const code = auth.checkOwnerCode(String(b.code ?? ""));
      if (code !== "ok") { page(res, setupPage(auth.ownerCodeFile, code === "locked" ? "Too many wrong codes. Locked for a few minutes." : "That is not the set-up code."), 400); return; }
      if (String(b.next ?? "") !== String(b.again ?? "")) { page(res, setupPage(auth.ownerCodeFile, "The two passphrases are not the same."), 400); return; }
      const out = await owner({ op: "set_passphrase", next: String(b.next ?? "") });
      if (!out.ok) { page(res, setupPage(auth.ownerCodeFile, String(out.error ?? "Not set.")), 400); return; }
      page(res, lockPage("Passphrase set. Type it to open the page.", true));
    })().catch(fail(res));
  });
  app.post("/owner/open", (await_urlencoded()), (req: Form, res: Html) => {
    const pass = String((req.body ?? {}).passphrase ?? "");
    void (async () => {
      const data = await owner({ op: "open", passphrase: pass });
      if (!data.ok) { page(res, lockPage(String(data.error ?? "Not opened.")), 401); return; }
      page(res, deskPage(ownerSessions.start(pass), data));
    })().catch(fail(res));
  });
  app.post("/owner/decide", (await_urlencoded()), (req: Form, res: Html) => {
    const b = req.body ?? {};
    const session = String(b.s ?? ""), pass = ownerSessions.pass(session);
    void (async () => {
      if (!pass) { page(res, lockPage("This page was locked after fifteen minutes. Type your passphrase again."), 401); return; }
      const out = await owner({ op: "decide", id: String(b.id ?? ""), decision: String(b.decision ?? ""), passphrase: pass });
      await showDesk(res, session, out.ok ? (b.decision === "approve" ? "Approved." : "Denied.") : String(out.error ?? "Not recorded."), Boolean(out.ok));
    })().catch(fail(res));
  });
  app.post("/owner/close", (await_urlencoded()), (req: Form, res: Html) => {
    ownerSessions.end(String((req.body ?? {}).s ?? ""));
    page(res, lockPage("Locked.", true));
  });

  // ---- the Command Center: one page, this computer only. Counts without the owner's session,
  // details and controls with it. The page and its data are guarded alike.
  type Json = { status(n: number): { json(b: unknown): void }; json(b: unknown): void; setHeader(k: string, v: string): void };
  type CenterReq = { body?: Record<string, string>; headers: Record<string, string | string[] | undefined>; socket?: { remoteAddress?: string } };
  const daemonAny = call as unknown as (m: string, p: Record<string, unknown>) => Promise<Record<string, unknown>>;
  const centerSession = (req: CenterReq): string => { const h = req.headers["x-center-session"]; const s = typeof h === "string" ? h : ""; return s && ownerSessions.pass(s) ? s : ""; };
  app.use("/center", (req: CenterReq, res: { status(n: number): { type(t: string): { send(b: string): void } }; setHeader(k: string, v: string): void }, next: () => void) => {
    if (!isLocalOnly(req.socket?.remoteAddress, req.headers)) { res.status(404).type("text").send("Not found"); return; }
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
    next();
  });
  app.get("/center", (_req: unknown, res: Html) => page(res, centerPage()));
  app.get("/center/data", (req: CenterReq, res: Json) => {
    void (async () => {
      const detail = Boolean(centerSession(req));
      // Which outside agents can read their desk right now: the ones holding a current standing key.
      const keyAgents = [...new Set(auth.listKeys().filter((k) => k.scope?.standing === true).map((k) => k.agent))];
      const out = await daemonAny("center.snapshot", { detail, keyAgents });
      if (!out?.ok || !out.snapshot) { res.status(503).json({ ok: false, error: String(out?.error ?? "the daemon gave no answer") }); return; }
      res.json({ ...(out.snapshot as Record<string, unknown>), local: centerLocal(opts.dir, detail, String(out.version ?? "")) });
    })().catch((e) => { log.error(`[gateway] center data failed: ${(e as Error).message}`); res.status(503).json({ ok: false, error: "no reading" }); });
  });
  app.post("/center/open", (await_urlencoded()), (req: CenterReq, res: Json) => {
    void (async () => {
      const pass = String((req.body ?? {}).passphrase ?? "");
      const data = await owner({ op: "open", passphrase: pass });
      if (!data.ok) { res.json({ ok: false, error: String(data.error ?? "Not opened.") }); return; }
      res.json({ ok: true, s: ownerSessions.start(pass) });
    })().catch(() => res.json({ ok: false, error: "Something went wrong. Nothing was opened." }));
  });
  app.post("/center/close", (await_urlencoded()), (req: CenterReq, res: Json) => {
    const h = req.headers["x-center-session"]; if (typeof h === "string") ownerSessions.end(h);
    res.json({ ok: true });
  });
  app.post("/center/decide", (await_urlencoded()), (req: CenterReq, res: Json) => {
    void (async () => {
      const s = centerSession(req);
      if (!s) { res.json({ ok: false, error: "Locked. Type your passphrase again." }); return; }
      const b = req.body ?? {};
      const out = await owner({ op: "decide", id: String(b.id ?? ""), decision: String(b.decision ?? ""), passphrase: ownerSessions.pass(s) });
      res.json({ ok: Boolean(out.ok), error: out.ok ? undefined : String(out.error ?? "Not recorded.") });
    })().catch(() => res.json({ ok: false, error: "Something went wrong. Nothing was recorded." }));
  });
  app.post("/center/wake", (await_urlencoded()), (req: CenterReq, res: Json) => {
    void (async () => {
      const s = centerSession(req);
      if (!s) { res.json({ ok: false, error: "Locked. Type your passphrase again." }); return; }
      // The passphrase is checked again by the daemon before the switch is touched.
      const still = await owner({ op: "open", passphrase: ownerSessions.pass(s) });
      if (!still.ok) { ownerSessions.end(s); res.json({ ok: false, error: String(still.error ?? "Locked.") }); return; }
      const to = String((req.body ?? {}).to ?? "");
      if (to !== "stop" && to !== "resume") { res.json({ ok: false, error: "Say stop or resume." }); return; }
      const out = await daemonAny("wake.stop", { stopped: to === "stop" });
      res.json({ ok: Boolean(out?.ok), error: out?.ok ? undefined : String(out?.error ?? "The daemon gave no answer.") });
    })().catch(() => res.json({ ok: false, error: "Something went wrong. Nothing was changed." }));
  });

  const bearer = requireBearerAuth({
    verifier: provider as never,
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(mcpUrl),
  });
  const sessions = new Map<string, string>(); // agent name -> daemon session id for this run

  app.post("/mcp", bearer, async (req: { body: unknown; headers?: Record<string, string | string[] | undefined>; auth?: { extra?: { agent?: string; scope?: KeyScope; key?: string } } }, res: { on(ev: string, fn: () => void): void; headersSent: boolean; status(n: number): { json(b: unknown): void; end(): void } }) => {
    const agent = remoteAgentName(req.auth?.extra?.agent);
    try {
      // One line per request: who asked and which method. Never the body, so no memory text or secret reaches the log.
      console.error(`[gateway] ${new Date().toISOString().slice(0, 19)}Z ${req.auth?.extra?.key ? `key ${req.auth.extra.key}` : `agent ${agent}`}: ${requestMethods(req.body)}`);
      // Events are advertised only where they can be used: a standing key, on a gateway that has a hub.
      const hub = opts.events;
      const offersEvents = Boolean(hub && req.auth?.extra?.key && req.auth.extra.scope?.standing === true);
      const server = new Server({ name: "sould", version: GATEWAY_VERSION }, { capabilities: (offersEvents ? { tools: {}, events: {} } : { tools: {} }) as never });
      const eventCall = async <T>(run: () => Promise<T> | T): Promise<T> => {
        try { if (!hub) throw new EventError(E_FORBIDDEN, "Events are not offered here."); return await run(); }
        catch (e) { if (e instanceof EventError) throw new McpError(e.code, e.message, e.data); throw e; }
      };
      server.setRequestHandler(EventsListSchema, async () => eventCall(() => ({ events: offersEvents ? eventCatalog() : [] })) as never);
      server.setRequestHandler(EventsSubscribeSchema, async (r) => eventCall(() => hub!.subscribe(req.auth?.extra?.key, (r.params ?? {}) as Record<string, unknown>)) as never);
      server.setRequestHandler(EventsUnsubscribeSchema, async (r) => eventCall(() => hub!.unsubscribe(req.auth?.extra?.key, (r.params ?? {}) as Record<string, unknown>)) as never);
      // A key's presence decides the scope: a key with a damaged scope still counts as scoped.
      const keyName = req.auth?.extra?.key;
      const scope = keyName ? { ...(req.auth?.extra?.scope ?? { memories: [], desk: [] }), key: keyName } : undefined;
      const who = keyName ? `${agent}#key-${keyName}` : agent;
      // The file hand-over tool: only when switched on, and only for a key that holds a grant.
      const offersFiles = Boolean(opts.files && keyName && opts.files.grants.forKey(keyName).length > 0);
      const toolList = () => [...gatewayTools(scope ?? false), ...(offersFiles ? [fileTool()] : [])];
      const toolCall = (name: string, args: Record<string, unknown>) => {
        if (name === FILE_TOOL_NAME && offersFiles) return receiveFile(opts.files!, keyName, agent, scope, args);
        if (!sessions.has(who)) sessions.set(who, `gateway-${who.replace("#", "-")}-${randomUUID()}`);
        return forwardToolCall(call, agent, sessions.get(who)!, name, args, scope);
      };
      // The newer revision, only when switched on: answered here, with the same tools, scope and events as below.
      if (opts.modern && isModern(req.body, req.headers ?? {})) {
        const guard = async <T>(run: () => Promise<T> | T): Promise<T> => { if (!hub) throw new EventError(E_FORBIDDEN, "Events are not offered here."); return run(); };
        const out = await modernAnswer(req.body, {
          version: GATEWAY_VERSION, offersEvents,
          tools: toolList,
          callTool: toolCall as never,
          events: {
            "events/list": () => guard(() => ({ events: offersEvents ? eventCatalog() : [] })),
            "events/subscribe": (p) => guard(() => hub!.subscribe(keyName, p)),
            "events/unsubscribe": (p) => guard(() => hub!.unsubscribe(keyName, p)),
          },
        });
        if (out.body === undefined) res.status(out.status).end(); else res.status(out.status).json(out.body);
        return;
      }
      server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: toolList() as never }));
      server.setRequestHandler(CallToolRequestSchema, async (r) => toolCall(r.params.name, (r.params.arguments ?? {}) as Record<string, unknown>));
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on("close", () => { void transport.close(); void server.close(); });
      await server.connect(transport);
      await transport.handleRequest(req as never, res as never, req.body);
    } catch (e) {
      log.error(`[gateway] request failed: ${(e as Error).message}`);
      if (!res.headersSent) res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal error" }, id: null });
    }
  });
  const notAllowed = (_req: unknown, res: { status(n: number): { json(b: unknown): void } }) =>
    res.status(405).json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed." }, id: null });
  app.get("/mcp", bearer, notAllowed);
  app.delete("/mcp", bearer, notAllowed);
  app.get("/healthz", (_req: unknown, res: { json(b: unknown): void }) => res.json({ ok: true, name: "sould-gateway", version: GATEWAY_VERSION }));
  return app;
}

/** Form bodies for the approval page, without pulling in another dependency. */
function await_urlencoded() {
  return (req: { headers: Record<string, string | undefined>; body?: unknown; on(ev: string, fn: (c?: Buffer) => void): void }, _res: unknown, next: () => void) => {
    if (!String(req.headers["content-type"] ?? "").startsWith("application/x-www-form-urlencoded")) { next(); return; }
    let raw = "";
    req.on("data", (c) => { if (raw.length < 8192) raw += c!.toString("utf8"); });
    req.on("end", () => { req.body = Object.fromEntries(new URLSearchParams(raw)); next(); });
  };
}

async function main(): Promise<void> {
  const port = parseInt(process.env.SOULD_GATEWAY_PORT ?? "19780", 10);
  const dir = process.env.SOULD_GATEWAY_DIR ?? join(homedir(), ".sould", "gateway");
  const publicUrl = (process.env.SOULD_GATEWAY_PUBLIC_URL ?? "").trim();
  if (publicUrl && !publicUrl.startsWith("https://")) throw new Error("SOULD_GATEWAY_PUBLIC_URL must be an https address.");
  const issuer = new URL(publicUrl || `http://127.0.0.1:${port}`);
  const auth = new GatewayAuth(dir);
  if (process.argv.includes("--revoke-all")) { auth.revokeAll(); console.error("[gateway] every app, token and access key has been forgotten."); return; }
  const flag = (name: string) => { const i = process.argv.indexOf(name); return i >= 0 ? (process.argv[i + 1] ?? "") : null; };
  if (process.argv.includes("--list-keys")) {
    const keys = auth.listKeys();
    console.error(keys.length ? keys.map((k) => `${k.name}: agent ${k.agent}, memories ${k.scope?.memories?.join(" ") || "none"}, desk ${k.scope?.desk?.join(" ") || "none"}${k.scope?.standing === true ? `, standing (desk items addressed to ${k.agent} and what is attached to them)` : ""}${k.scope?.search === true ? `, searching (memories the access policy lets ${k.agent} read)` : ""}${k.scope?.reads ? `, reads classes ${k.scope.reads.classes.join(" ") || "none"}${k.scope.reads.unclassified ? " + unclassified" : ""}${k.scope.reads.history ? " + conversation history" : ""}${k.scope.reads.knowledge ? " + concepts, files, reflections, skills" : ""}` : ""}${k.scope?.writes?.length ? `, may save in ${k.scope.writes.join(" ")}` : ""}, approved as ${k.approval}`).join("\n") : "No access keys.");
    return;
  }
  if (process.argv.includes("--list-events")) {
    // Read straight from the file: no daemon, no secrets shown.
    const subs = new EventHub(dir, { post: safePost, feed: async () => [], record: async () => {}, keyScope: () => undefined }).list();
    console.error(subs.length ? subs.map((s) => `${s.id}: key ${s.key}, agent ${s.agent}, to ${new URL(s.url).host}, until ${new Date(s.expiresAt).toISOString().slice(0, 16).replace("T", " ")} UTC`).join("\n") : "No event subscriptions.");
    return;
  }
  // File grants: made, listed and withdrawn only from this computer's command line. They change no key's scope.
  if (process.argv.includes("--wake-log")) {
    const lines = wakeLog(dir);
    console.error(lines.length ? lines.join("\n") : "No unattended session has been started or held. The waker runs only when the gateway is started with SOULD_WAKE=1.");
    const left = wakeWaiting(dir);
    console.error(left.length ? `\nWaiting for an attended session (${left.length}):\n${left.map((w) => `  ${w.item}  request ${w.request}  ${w.why}`).join("\n")}` : "\nNothing is waiting for an attended session.");
    return;
  }
  if (process.argv.includes("--file-grant-history")) {
    let h = ""; try { h = readFileSync(new FileGrants(dir).history, "utf8").trim(); } catch { /* none yet */ }
    console.error(h || "No file grant has been made or withdrawn."); return;
  }
  if (process.argv.includes("--list-file-grants")) {
    const g = new FileGrants(dir).list();
    console.error(g.length ? g.map((x) => `key ${x.key}, ${x.item}: ${x.slots.length} slots (${x.slots.slice(0, 4).join(", ")}${x.slots.length > 4 ? ", ..." : ""})`).join("\n") : "No file grants.");
    return;
  }
  const grantArg = flag("--grant-files");
  if (grantArg !== null) {
    const [k, it, sl] = grantArg.split("|");
    if (!auth.listKeys().some((r) => r.name === k)) { console.error(`[gateway] there is no access key named ${k}.`); process.exitCode = 1; return; }
    try { const g = new FileGrants(dir).grant(k ?? "", it ?? "", (sl ?? "").split(",").filter(Boolean)); console.error(`[gateway] key ${g.key} may hand over ${g.slots.length} files for ${g.item}. It takes effect only while the gateway runs with SOULD_GATEWAY_FILES=1.`); }
    catch (e) { console.error(`[gateway] no grant made: ${(e as Error).message}`); process.exitCode = 1; }
    return;
  }
  const ungrant = flag("--revoke-files");
  if (ungrant !== null) { const [k, it] = ungrant.split("|"); console.error(`[gateway] ${new FileGrants(dir).revoke(k ?? "", it || undefined)} file grants withdrawn.`); return; }
  const revokeName = flag("--revoke-key");
  if (revokeName !== null) {
    console.error(auth.revokeKey(revokeName) ? `[gateway] the access key ${revokeName} is revoked. It stops working now.` : `[gateway] there is no access key named ${revokeName}.`);
    return;
  }

  const logger = { info: log.info, warn: log.warn, error: log.error };
  const ep = await ensureDaemon({ log: logger });
  const ipc = ep.tcpPort !== undefined
    ? new IpcClient({ socketPath: null, tcpHost: ep.tcpHost, tcpPort: ep.tcpPort, log: logger })
    : new IpcClient({ socketPath: ep.socketPath, log: logger });
  await ipc.connect();
  const hs = await ipc.handshake({ pid: process.pid, version: GATEWAY_VERSION, sessionId: `gateway-${process.pid}` });
  if (!versionAtLeast(hs.daemonVersion, MIN_DAEMON_VERSION)) {
    throw new Error(`The running Sould daemon is ${hs.daemonVersion}. The gateway needs ${MIN_DAEMON_VERSION} or newer, because older daemons do not check owner approvals or record what an access key does. Restart Claude Code so the new daemon takes over, then start the gateway again.`);
  }
  const issueId = flag("--issue-key");
  if (issueId !== null) {
    // The approval is spent in the daemon, which hands back exactly what the owner approved.
    const out = await ipc.call("owner.page", { sessionId: "gateway-keys", args: { op: "redeem", id: issueId, kind: "issue_key" } }, 60_000) as { ok?: boolean; error?: string; content?: { name: string; agent: string; memories: string[]; desk: string[]; standing?: boolean; search?: boolean; reads?: KeyScope["reads"]; writes?: KeyScope["writes"] } };
    if (!out?.ok || !out.content) { console.error(`[gateway] no key issued: ${out?.error ?? "the daemon gave no answer"}`); process.exitCode = 1; await ipc.close?.(); return; }
    const file = auth.issueKey(out.content.name, out.content.agent, { memories: out.content.memories, desk: out.content.desk, standing: out.content.standing === true, search: out.content.search === true, ...(out.content.reads ? { reads: out.content.reads } : {}), ...(out.content.writes ? { writes: out.content.writes } : {}) }, issueId);
    console.error(`[gateway] access key ${out.content.name} issued for the agent ${out.content.agent}. Its value is in ${file} (not shown here).`);
    await ipc.close?.();
    return;
  }
  const logName = flag("--key-log");
  if (logName !== null) {
    const out = await ipc.call("owner.page", { sessionId: "gateway-keys", args: { op: "key_log", key: logName } }, 60_000) as { ok?: boolean; error?: string; lines?: string[] };
    console.error(out?.ok ? (out.lines?.length ? out.lines.join("\n") : "No calls recorded for that key.") : `[gateway] ${out?.error ?? "the daemon gave no answer"}`);
    await ipc.close?.();
    return;
  }
  if (process.argv.includes("--wake-stop") || process.argv.includes("--wake-resume")) {
    const stopped = process.argv.includes("--wake-stop");
    const out = await ipc.call("wake.stop", { stopped }, 60_000) as { ok?: boolean; error?: string; stopped?: boolean; generation?: number };
    console.error(out?.ok ? `[gateway] unattended sessions are ${out.stopped ? "stopped" : "allowed again"} (generation ${out.generation}). Any unattended session that was running can no longer write.${stopped ? "" : " The waker itself runs only when the gateway was started with SOULD_WAKE=1."}` : `[gateway] ${out?.error ?? "the daemon gave no answer"}`);
    if (!out?.ok) process.exitCode = 1;
    await ipc.close?.();
    return;
  }
  const call: DaemonCall = (method, params) => ipc.call(method, params, 120_000);

  const events = makeEventHub(dir, auth, call);
  const modern = process.env.SOULD_GATEWAY_MODERN === "1";
  if (modern) console.error("[gateway] the 2026-07-28 revision (server/discover) is switched on");
  const files = process.env.SOULD_GATEWAY_FILES === "1" ? makeFileDeps(dir, call) : undefined;
  if (files) console.error("[gateway] file hand-over (desk_file) is switched on for keys that hold a grant");
  const app = buildApp({ auth, call, issuer, port, events, modern, files, dir, allowedHosts: publicUrl ? [issuer.hostname, "127.0.0.1", "localhost"] : undefined });
  // Every 15 seconds: send what is owed to subscribers, drop what must be dropped.
  setInterval(() => { void events.tick().catch((e) => log.error(`[gateway] events pass failed: ${(e as Error).message}`)); }, 15_000).unref?.();
  // The waker: off unless switched on. On, it starts an unattended, desk-only Claude Code
  // session when another agent wrote on the desk and no attended session is present.
  if (process.env.SOULD_WAKE === "1") {
    const wakeAgent = "claude-code";
    const daemonFeed = call as unknown as (m: string, p: Record<string, unknown>) => Promise<{ ok?: boolean; items?: LocalFeedItem[]; error?: string }>;
    const waker = new Waker(dir, wakeAgent, {
      feed: async (agent) => {
        const out = await daemonFeed("wake.feed", { agent });
        if (!out?.ok) throw new Error(out?.error ?? "the daemon gave no answer (it may be older than this gateway)");
        return out.items ?? [];
      },
      stopped: async () => {
        const st = await (call as unknown as (m: string, p: Record<string, unknown>) => Promise<{ ok?: boolean; stopped?: boolean; generation?: number; error?: string }>)("wake.state", {});
        if (!st?.ok || typeof st.generation !== "number") throw new Error(st?.error ?? "the daemon gave no answer");
        return { stopped: st.stopped === true, generation: st.generation };
      },
      run: makeRunner(dir, wakeAgent, (m) => console.error(`[gateway] ${m}`)),
      log: (m) => console.error(`[gateway] ${m}`),
    });
    console.error("[gateway] the waker is switched on: unattended desk-only Claude Code sessions (see --wake-log)");
    setInterval(() => { void waker.tick().catch((e) => log.error(`[gateway] wake pass failed: ${(e as Error).message}`)); }, 15_000).unref?.();
  }
  app.listen(port, "127.0.0.1", () => {
    console.error(`[gateway] listening on http://127.0.0.1:${port} (daemon ${hs.daemonVersion}); public address: ${publicUrl || "none, this machine only"}`);
    console.error(`[gateway] Command Center: http://127.0.0.1:${port}/center`);
    console.error(`[gateway] owner page: http://127.0.0.1:${port}/owner (set-up code file: ${auth.ownerCodeFile})`);
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((e) => { console.error(`[gateway] ${(e as Error).message}`); process.exit(1); });
}
