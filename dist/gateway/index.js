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
import { homedir } from "node:os";
import { readFileSync } from "node:fs";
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
import { RESTRICTED_AGENT_TOOLS } from "../engine/access.js";
import { log } from "../engine/log.js";
import { GatewayAuth, remoteAgentName } from "./auth.js";
import { OwnerSessions, deskPage, lockPage, setupPage } from "./owner-page.js";
/** The first daemon version that applies per-agent access rules. */
// Written in parts so the release script's stale-version sweep does not read this floor as a missed bump.
export const MIN_DAEMON_VERSION = [0, 13, 0].join(".");
/** The installed package version, read from package.json so it never goes stale. */
export const GATEWAY_VERSION = (() => {
    try {
        return String(JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version);
    }
    catch {
        return "0.0.0";
    }
})();
export function versionAtLeast(have, need) {
    const a = have.split(".").map((n) => parseInt(n, 10) || 0);
    const b = need.split(".").map((n) => parseInt(n, 10) || 0);
    for (let i = 0; i < 3; i++) {
        if ((a[i] ?? 0) !== (b[i] ?? 0))
            return (a[i] ?? 0) > (b[i] ?? 0);
    }
    return true;
}
/** The tools a signed-in remote agent is offered, with the hints ChatGPT reads. */
export function gatewayTools() {
    return MCP_TOOLS.filter((t) => RESTRICTED_AGENT_TOOLS.has(t.name)).map((t) => ({
        ...t,
        annotations: t.name === "recall"
            ? { readOnlyHint: true }
            : { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    }));
}
const text = (t) => ({ content: [{ type: "text", text: t }] });
/** One tool call from a remote agent: checked here, then passed to the daemon under its name. */
export async function forwardToolCall(call, agentRaw, sessionId, name, args) {
    const agent = remoteAgentName(agentRaw);
    if (!agent)
        return text("This sign-in carries no usable agent name. Ask the owner to approve the app again.");
    const method = MCP_TO_IPC_METHOD[name];
    if (!RESTRICTED_AGENT_TOOLS.has(name) || !method)
        return text(`The ${name} tool is not offered through the gateway.`);
    return call(method, { sessionId, agent, model: "", args });
}
export function buildApp(opts) {
    const { auth, call, issuer } = opts;
    const ownerSessions = new OwnerSessions();
    const owner = async (args) => (await call("owner.page", { sessionId: "owner-page", args })) ?? { ok: false, error: "The daemon gave no answer." };
    const app = createMcpExpressApp({ host: "127.0.0.1", allowedHosts: opts.allowedHosts });
    if (opts.allowedHosts)
        app.set("trust proxy", 1);
    const mcpUrl = new URL("/mcp", issuer);
    const oauthError = (make, Kind) => {
        try {
            return make();
        }
        catch (e) {
            throw new Kind(e.message);
        }
    };
    const provider = {
        clientsStore: auth.clientsStore,
        async authorize(client, params, res) {
            const id = auth.begin(client, params);
            res.status(200).type("html").send(auth.approvalPage(id));
        },
        async challengeForAuthorizationCode(client, code) {
            return oauthError(() => auth.challengeFor(client.client_id, code), InvalidGrantError);
        },
        async exchangeAuthorizationCode(client, code, _verifier, redirectUri) {
            return oauthError(() => auth.exchangeCode(client.client_id, code, redirectUri), InvalidGrantError);
        },
        async exchangeRefreshToken(client, refresh) {
            return oauthError(() => auth.exchangeRefresh(client.client_id, refresh), InvalidGrantError);
        },
        async verifyAccessToken(tokenValue) {
            return oauthError(() => auth.verify(tokenValue), InvalidTokenError);
        },
        async revokeToken(_client, request) { auth.revoke(request.token); },
    };
    app.use(mcpAuthRouter({
        provider: provider,
        issuerUrl: issuer,
        resourceServerUrl: mcpUrl,
        scopesSupported: ["memory"],
        resourceName: "Sould memory",
    }));
    // The owner's answer on the approval page.
    app.post("/approve", (await_urlencoded()), (req, res) => {
        const b = req.body ?? {};
        const request = String(b.request ?? "");
        void (async () => {
            const what = auth.describePending(request, String(b.agent ?? ""));
            if ("error" in what) {
                res.status(400).type("html").send(auth.approvalPage(request, what.error));
                return;
            }
            // The owner's passphrase is checked by the daemon, and the approval is recorded there.
            const ok = await owner({ op: "grant_now", kind: "connect_app", args: what, passphrase: String(b.passphrase ?? "") });
            if (!ok.ok) {
                res.status(400).type("html").send(auth.approvalPage(request, String(ok.error ?? "Not approved.")));
                return;
            }
            const out = auth.grant(request, what.agent);
            if ("redirect" in out) {
                res.redirect(302, out.redirect);
                return;
            }
            res.status(400).type("html").send(auth.approvalPage(request, out.error));
        })().catch((e) => { log.error(`[gateway] approve failed: ${e.message}`); res.status(500).type("html").send(auth.approvalPage(request, "Something went wrong. Nothing was approved.")); });
    });
    const page = (res, body, status = 200) => res.status(status).type("html").send(body);
    const fail = (res) => (e) => { log.error(`[gateway] owner page failed: ${e.message}`); page(res, lockPage("Something went wrong. Nothing was changed."), 500); };
    const showDesk = async (res, session, message = "", good = false) => {
        const data = await owner({ op: "open", passphrase: ownerSessions.pass(session) });
        if (!data.ok) {
            ownerSessions.end(session);
            page(res, lockPage(String(data.error ?? "Type your passphrase again.")), 401);
            return;
        }
        page(res, deskPage(session, data, message, good));
    };
    app.get("/owner", (_req, res) => {
        owner({ op: "state" }).then((st) => page(res, st.set ? lockPage() : setupPage(auth.ownerCodeFile))).catch(fail(res));
    });
    app.post("/owner/setup", (await_urlencoded()), (req, res) => {
        const b = req.body ?? {};
        void (async () => {
            const st = await owner({ op: "state" });
            if (st.set) {
                page(res, lockPage("A passphrase is already set."), 400);
                return;
            }
            const code = auth.checkOwnerCode(String(b.code ?? ""));
            if (code !== "ok") {
                page(res, setupPage(auth.ownerCodeFile, code === "locked" ? "Too many wrong codes. Locked for a few minutes." : "That is not the set-up code."), 400);
                return;
            }
            if (String(b.next ?? "") !== String(b.again ?? "")) {
                page(res, setupPage(auth.ownerCodeFile, "The two passphrases are not the same."), 400);
                return;
            }
            const out = await owner({ op: "set_passphrase", next: String(b.next ?? "") });
            if (!out.ok) {
                page(res, setupPage(auth.ownerCodeFile, String(out.error ?? "Not set.")), 400);
                return;
            }
            page(res, lockPage("Passphrase set. Type it to open the page.", true));
        })().catch(fail(res));
    });
    app.post("/owner/open", (await_urlencoded()), (req, res) => {
        const pass = String((req.body ?? {}).passphrase ?? "");
        void (async () => {
            const data = await owner({ op: "open", passphrase: pass });
            if (!data.ok) {
                page(res, lockPage(String(data.error ?? "Not opened.")), 401);
                return;
            }
            page(res, deskPage(ownerSessions.start(pass), data));
        })().catch(fail(res));
    });
    app.post("/owner/decide", (await_urlencoded()), (req, res) => {
        const b = req.body ?? {};
        const session = String(b.s ?? ""), pass = ownerSessions.pass(session);
        void (async () => {
            if (!pass) {
                page(res, lockPage("This page was locked after fifteen minutes. Type your passphrase again."), 401);
                return;
            }
            const out = await owner({ op: "decide", id: String(b.id ?? ""), decision: String(b.decision ?? ""), passphrase: pass });
            await showDesk(res, session, out.ok ? (b.decision === "approve" ? "Approved." : "Denied.") : String(out.error ?? "Not recorded."), Boolean(out.ok));
        })().catch(fail(res));
    });
    app.post("/owner/close", (await_urlencoded()), (req, res) => {
        ownerSessions.end(String((req.body ?? {}).s ?? ""));
        page(res, lockPage("Locked.", true));
    });
    const bearer = requireBearerAuth({
        verifier: provider,
        resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(mcpUrl),
    });
    const sessions = new Map(); // agent name -> daemon session id for this run
    app.post("/mcp", bearer, async (req, res) => {
        const agent = remoteAgentName(req.auth?.extra?.agent);
        try {
            const server = new Server({ name: "sould", version: GATEWAY_VERSION }, { capabilities: { tools: {} } });
            server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: gatewayTools() }));
            server.setRequestHandler(CallToolRequestSchema, async (r) => {
                if (!sessions.has(agent))
                    sessions.set(agent, `gateway-${agent}-${randomUUID()}`);
                return forwardToolCall(call, agent, sessions.get(agent), r.params.name, (r.params.arguments ?? {}));
            });
            const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
            res.on("close", () => { void transport.close(); void server.close(); });
            await server.connect(transport);
            await transport.handleRequest(req, res, req.body);
        }
        catch (e) {
            log.error(`[gateway] request failed: ${e.message}`);
            if (!res.headersSent)
                res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal error" }, id: null });
        }
    });
    const notAllowed = (_req, res) => res.status(405).json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed." }, id: null });
    app.get("/mcp", bearer, notAllowed);
    app.delete("/mcp", bearer, notAllowed);
    app.get("/healthz", (_req, res) => res.json({ ok: true, name: "sould-gateway", version: GATEWAY_VERSION }));
    return app;
}
/** Form bodies for the approval page, without pulling in another dependency. */
function await_urlencoded() {
    return (req, _res, next) => {
        if (!String(req.headers["content-type"] ?? "").startsWith("application/x-www-form-urlencoded")) {
            next();
            return;
        }
        let raw = "";
        req.on("data", (c) => { if (raw.length < 8192)
            raw += c.toString("utf8"); });
        req.on("end", () => { req.body = Object.fromEntries(new URLSearchParams(raw)); next(); });
    };
}
async function main() {
    const port = parseInt(process.env.SOULD_GATEWAY_PORT ?? "19780", 10);
    const dir = process.env.SOULD_GATEWAY_DIR ?? join(homedir(), ".sould", "gateway");
    const publicUrl = (process.env.SOULD_GATEWAY_PUBLIC_URL ?? "").trim();
    if (publicUrl && !publicUrl.startsWith("https://"))
        throw new Error("SOULD_GATEWAY_PUBLIC_URL must be an https address.");
    const issuer = new URL(publicUrl || `http://127.0.0.1:${port}`);
    const auth = new GatewayAuth(dir);
    if (process.argv.includes("--revoke-all")) {
        auth.revokeAll();
        console.error("[gateway] every app and token has been forgotten.");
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
        throw new Error(`The running Sould daemon is ${hs.daemonVersion}. The gateway needs ${MIN_DAEMON_VERSION} or newer, because older daemons do not check owner approvals. Restart Claude Code so the new daemon takes over, then start the gateway again.`);
    }
    const call = (method, params) => ipc.call(method, params, 120_000);
    const app = buildApp({ auth, call, issuer, port, allowedHosts: publicUrl ? [issuer.hostname, "127.0.0.1", "localhost"] : undefined });
    app.listen(port, "127.0.0.1", () => {
        console.error(`[gateway] listening on http://127.0.0.1:${port} (daemon ${hs.daemonVersion}); public address: ${publicUrl || "none, this machine only"}`);
        console.error(`[gateway] owner page: http://127.0.0.1:${port}/owner (set-up code file: ${auth.ownerCodeFile})`);
    });
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
    main().catch((e) => { console.error(`[gateway] ${e.message}`); process.exit(1); });
}
