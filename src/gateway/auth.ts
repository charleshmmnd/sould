/**
 * Sign-in for the Sould gateway (1.0 shared memory).
 *
 * A model outside this machine (ChatGPT is the first) can only reach the memory through the
 * gateway, and only after the owner has approved that one app in his own browser. This file is
 * the approval and the tokens:
 *
 *   - an app registers itself (the standard dynamic registration ChatGPT uses);
 *   - it sends the owner to the approval page, which names the app and asks for the owner's
 *     passphrase (src/engine/owner.ts). Nothing is granted without it. The code file made on
 *     first start now only proves someone is at the owner's computer when the passphrase is
 *     first set: every local agent can read that file, so it approves nothing;
 *   - approval gives the app a short-lived access token and a longer refresh token, both tied
 *     to the agent name the owner approved. Only hashes of tokens are written to disk.
 *
 * The agent name is what the rest of Sould uses to decide what this app may read, so it can
 * never be one of the names that mean "runs on the owner's machine".
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LOCAL_AGENTS, cleanScope, type KeyScope } from "../engine/access.js";

export interface KeyRow { name: string; agent: string; scope: KeyScope; createdAt: number; approval: string }
import { cleanIdentityToken } from "../shared/agent-identity.js";

export const ACCESS_TTL_S = 3600;
export const REFRESH_TTL_S = 60 * 24 * 3600;
export const CODE_TTL_MS = 5 * 60_000;
export const PENDING_TTL_MS = 10 * 60_000;
export const MAX_CLIENTS = 40;
export const MAX_BAD_CODES = 5;
export const LOCK_MS = 15 * 60_000;

export interface ClientInfo { client_id: string; redirect_uris: string[]; client_name?: string; [k: string]: unknown }
export interface AuthParams { state?: string; scopes?: string[]; codeChallenge: string; redirectUri: string; resource?: URL }
interface TokenRow { kind: "access" | "refresh"; clientId: string; agent: string; expiresAt: number; resource?: string }
interface Pending { client: ClientInfo; params: AuthParams; at: number }
interface Code { clientId: string; agent: string; challenge: string; redirectUri: string; resource?: string; at: number }

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const token = (bytes = 32) => randomBytes(bytes).toString("base64url");

/** The agent name an approval may grant: a clean token that is not a local agent's name. */
export function remoteAgentName(raw: unknown): string {
  const name = cleanIdentityToken(typeof raw === "string" ? raw : "");
  if (!name || name === "unknown" || LOCAL_AGENTS.has(name)) return "";
  return name;
}

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
}

export class GatewayAuth {
  private clients = new Map<string, ClientInfo>();
  private tokens = new Map<string, TokenRow>();
  private pending = new Map<string, Pending>();
  private codes = new Map<string, Code>();
  private badCodes = 0;
  private lockedUntil = 0;

  constructor(private readonly dir: string, private readonly now: () => number = Date.now) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.clients = new Map(Object.entries(this.readJson<Record<string, ClientInfo>>("clients.json", {})));
    this.tokens = new Map(Object.entries(this.readJson<Record<string, TokenRow>>("tokens.json", {})));
    if (!existsSync(this.ownerCodeFile)) this.writePrivate("owner-code", token(18) + "\n");
  }

  get ownerCodeFile(): string { return join(this.dir, "owner-code"); }

  private readJson<T>(name: string, fallback: T): T {
    try { return JSON.parse(readFileSync(join(this.dir, name), "utf8")) as T; } catch { return fallback; }
  }
  private writePrivate(name: string, body: string): void {
    const file = join(this.dir, name);
    writeFileSync(file, body, { mode: 0o600 });
    try { chmodSync(file, 0o600); } catch { /* best effort on filesystems without modes */ }
  }
  private saveTokens(): void {
    const t = this.now() / 1000;
    for (const [k, v] of this.tokens) if (v.expiresAt < t) this.tokens.delete(k);
    this.writePrivate("tokens.json", JSON.stringify(Object.fromEntries(this.tokens)));
  }

  // ---- the store the protocol library asks for
  readonly clientsStore = {
    getClient: (id: string): ClientInfo | undefined => this.clients.get(id),
    registerClient: (client: ClientInfo): ClientInfo => {
      if (this.clients.size >= MAX_CLIENTS) throw new Error("This gateway already holds its maximum number of registered apps.");
      this.clients.set(client.client_id, client);
      this.writePrivate("clients.json", JSON.stringify(Object.fromEntries(this.clients)));
      return client;
    },
  };

  // ---- approval
  /** Step one: remember the request and hand back the id the approval page posts. */
  begin(client: ClientInfo, params: AuthParams): string {
    const t = this.now();
    for (const [k, v] of this.pending) if (t - v.at > PENDING_TTL_MS) this.pending.delete(k);
    const id = token(18);
    this.pending.set(id, { client, params, at: t });
    return id;
  }

  pendingFor(id: string): Pending | undefined {
    const p = this.pending.get(id);
    if (!p || this.now() - p.at > PENDING_TTL_MS) return undefined;
    return p;
  }

  /**
   * The set-up code from the file on the owner's own computer. Since 1.0 it proves only that
   * someone is at that computer, which is what setting the passphrase for the first time needs.
   * It no longer approves anything: every local agent can read that file.
   */
  checkOwnerCode(typedCode: string): "ok" | "locked" | "wrong" {
    const t = this.now();
    if (t < this.lockedUntil) return "locked";
    let real = "";
    try { real = readFileSync(this.ownerCodeFile, "utf8").trim(); } catch { /* treated as wrong */ }
    const a = Buffer.from(sha(String(typedCode).trim()));
    const b = Buffer.from(sha(real));
    if (!real || !timingSafeEqual(a, b)) {
      if (++this.badCodes >= MAX_BAD_CODES) { this.lockedUntil = t + LOCK_MS; this.badCodes = 0; }
      return "wrong";
    }
    this.badCodes = 0;
    return "ok";
  }

  /** What the app-approval form is about to grant, for the daemon to approve under the passphrase. */
  describePending(id: string, agentRaw: string): { app: string; agent: string } | { error: string } {
    const p = this.pendingFor(id);
    if (!p) return { error: "This approval request has expired. Start again from the app." };
    const agent = remoteAgentName(agentRaw);
    if (!agent) return { error: "That agent name cannot be used. Pick a name for this app, for example astra." };
    return { app: `${String(p.client.client_name ?? "An app that gave no name")} (returning to ${new URL(p.params.redirectUri).host})`, agent };
  }

  /**
   * Step two: the owner approved. The caller has already had the daemon check his passphrase
   * for this app and this agent name. Returns where to send the browser, or why not.
   */
  grant(id: string, agentRaw: string): { redirect: string } | { error: string } {
    const t = this.now();
    const p = this.pendingFor(id);
    if (!p) return { error: "This approval request has expired. Start again from the app." };
    const agent = remoteAgentName(agentRaw);
    if (!agent) return { error: "That agent name cannot be used. Pick a name for this app, for example astra." };
    this.pending.delete(id);
    const code = token(24);
    this.codes.set(code, {
      clientId: p.client.client_id, agent, challenge: p.params.codeChallenge,
      redirectUri: p.params.redirectUri, resource: p.params.resource?.toString(), at: t,
    });
    const to = new URL(p.params.redirectUri);
    to.searchParams.set("code", code);
    if (p.params.state) to.searchParams.set("state", p.params.state);
    return { redirect: to.toString() };
  }

  challengeFor(clientId: string, code: string): string {
    const c = this.codes.get(code);
    if (!c || c.clientId !== clientId || this.now() - c.at > CODE_TTL_MS) throw new Error("invalid authorization code");
    return c.challenge;
  }

  private issue(clientId: string, agent: string, resource?: string) {
    const t = Math.floor(this.now() / 1000);
    const access = token(), refresh = token();
    this.tokens.set(sha(access), { kind: "access", clientId, agent, expiresAt: t + ACCESS_TTL_S, resource });
    this.tokens.set(sha(refresh), { kind: "refresh", clientId, agent, expiresAt: t + REFRESH_TTL_S, resource });
    this.saveTokens();
    return { access_token: access, token_type: "bearer", expires_in: ACCESS_TTL_S, refresh_token: refresh, scope: "memory" };
  }

  /** A code buys tokens once. The redirect address must be the one it was issued for. */
  exchangeCode(clientId: string, code: string, redirectUri?: string) {
    const c = this.codes.get(code);
    this.codes.delete(code);
    if (!c || c.clientId !== clientId || this.now() - c.at > CODE_TTL_MS) throw new Error("invalid authorization code");
    if (redirectUri && redirectUri !== c.redirectUri) throw new Error("redirect address does not match");
    return this.issue(clientId, c.agent, c.resource);
  }

  /** A refresh token is used once and replaced. */
  exchangeRefresh(clientId: string, refresh: string) {
    const row = this.tokens.get(sha(refresh));
    if (!row || row.kind !== "refresh" || row.clientId !== clientId || row.expiresAt < this.now() / 1000) throw new Error("invalid refresh token");
    this.tokens.delete(sha(refresh));
    return this.issue(clientId, row.agent, row.resource);
  }

  // ---- access keys: a fixed credential for one narrow job, issued on the owner's approval
  private readKeys(): Record<string, KeyRow> {
    // Read from disk on every check, so a key revoked by another process stops working at once.
    const raw = this.readJson<Record<string, KeyRow>>("keys.json", {});
    return raw && typeof raw === "object" ? raw : {};
  }
  keyFile(name: string): string { return join(this.dir, "keys", `${name}.token`); }
  /** The same value as a ready "Authorization" header, for a relay that reads a header from a file. */
  bearerFile(name: string): string { return join(this.dir, "keys", `${name}.bearer`); }

  /** Make a key. The value goes only into a file the owner's account can read; its hash is kept. */
  issueKey(name: string, agentRaw: string, scopeRaw: unknown, approval: string): string {
    const agent = remoteAgentName(agentRaw);
    if (!/^[a-z0-9][a-z0-9-]{2,39}$/.test(name) || !agent) throw new Error("That key name or agent name cannot be used.");
    const keys = this.readKeys();
    if (Object.values(keys).some((k) => k.name === name)) throw new Error(`A key named ${name} already exists. Revoke it first.`);
    const value = `sould_key_${token(32)}`;
    keys[sha(value)] = { name, agent, scope: cleanScope(scopeRaw ?? {})!, createdAt: Math.floor(this.now() / 1000), approval };
    mkdirSync(join(this.dir, "keys"), { recursive: true, mode: 0o700 });
    this.writePrivate(join("keys", `${name}.token`), value + "\n");
    this.writePrivate(join("keys", `${name}.bearer`), `Bearer ${value}`);
    this.writePrivate("keys.json", JSON.stringify(keys));
    return this.keyFile(name);
  }
  /** The off switch for one key. True if there was one. */
  revokeKey(name: string): boolean {
    const keys = this.readKeys();
    const hit = Object.entries(keys).filter(([, k]) => k.name === name);
    for (const [h] of hit) delete keys[h];
    if (hit.length) this.writePrivate("keys.json", JSON.stringify(keys));
    try { rmSync(this.keyFile(name), { force: true }); } catch { /* already gone */ }
    try { rmSync(this.bearerFile(name), { force: true }); } catch { /* already gone */ }
    return hit.length > 0;
  }
  listKeys(): KeyRow[] { return Object.values(this.readKeys()); }
  private keyFor(value: string): KeyRow | undefined {
    if (!value.startsWith("sould_key_")) return undefined;
    const row = this.readKeys()[sha(value)];
    return row && typeof row.name === "string" && remoteAgentName(row.agent) ? row : undefined;
  }

  verify(access: string): { token: string; clientId: string; scopes: string[]; expiresAt: number; extra: { agent: string; scope?: KeyScope; key?: string } } {
    const key = this.keyFor(access);
    if (key) {
      // A key always carries a scope. A stored row without a usable one reads nothing.
      return { token: access, clientId: `key:${key.name}`, scopes: ["memory"], expiresAt: Math.floor(this.now() / 1000) + 300, extra: { agent: key.agent, scope: cleanScope({ ...(key.scope ?? {}), key: key.name })!, key: key.name } };
    }
    const row = this.tokens.get(sha(access));
    if (!row || row.kind !== "access" || row.expiresAt < this.now() / 1000 || !this.clients.has(row.clientId)) throw new Error("invalid access token");
    return { token: access, clientId: row.clientId, scopes: ["memory"], expiresAt: row.expiresAt, extra: { agent: row.agent } };
  }

  revoke(tokenValue: string): void {
    if (this.tokens.delete(sha(tokenValue))) this.saveTokens();
  }

  /** The owner's off switch: forget every app and every token. */
  revokeAll(): void {
    this.tokens.clear(); this.clients.clear(); this.codes.clear(); this.pending.clear();
    this.writePrivate("tokens.json", "{}");
    this.writePrivate("clients.json", "{}");
    for (const k of this.listKeys()) this.revokeKey(k.name);
    this.writePrivate("keys.json", "{}");
  }

  approvalPage(id: string, message = ""): string {
    const p = this.pendingFor(id);
    if (!p) return `<!doctype html><meta charset="utf-8"><title>Sould</title><p>This approval request has expired. Start again from the app.</p>`;
    const app = escapeHtml(String(p.client.client_name ?? "An app that gave no name"));
    const back = escapeHtml(new URL(p.params.redirectUri).host);
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Approve access to Sould</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:34rem;margin:8vh auto;padding:0 1.2rem;color:#16181d}
h1{font-size:1.4rem}label{display:block;margin:1rem 0 .3rem;font-weight:600}
input{font:inherit;padding:.55rem .7rem;width:100%;box-sizing:border-box;border:1px solid #8a8f99;border-radius:6px}
button{font:inherit;font-weight:600;margin-top:1.2rem;padding:.6rem 1.1rem;border:0;border-radius:6px;background:#16181d;color:#fff;cursor:pointer}
.err{color:#b00020;font-weight:600}.note{color:#4a4f59;font-size:.92rem}</style></head><body>
<h1>Approve access to your memory</h1>
<p><strong>${app}</strong> (returning to ${back}) is asking to read and write Sould memory.</p>
<p class="note">It will be able to search memories your access policy allows for the name below, save new ones under that name, and use the desk. It cannot replace what another agent wrote. By default it sees only records classed general or business.</p>
${message ? `<p class="err">${escapeHtml(message)}</p>` : ""}
<form method="post" action="/approve">
<input type="hidden" name="request" value="${escapeHtml(id)}">
<label for="agent">Name this app will write under</label>
<input id="agent" name="agent" value="astra" autocomplete="off" required>
<label for="code">Owner passphrase</label>
<input id="code" name="passphrase" type="password" autocomplete="current-password" required autofocus>
<p class="note">The passphrase you set on the owner page (/owner). Only you know it.</p>
<button type="submit">Approve</button>
</form></body></html>`;
  }
}
