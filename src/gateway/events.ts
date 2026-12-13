/**
 * MCP Events for the gateway (Sould 1.0): how the other model is told that work is waiting.
 *
 * ChatGPT subscribes (events/subscribe) with a webhook address and a signing secret. When a
 * desk item addressed to the subscribed key's agent is waiting on that agent, the gateway
 * posts one small signed event to the webhook. The event carries the item's id, kind, title
 * and who it is from. It never carries the body or an attached memory: the model reads those
 * through the desk and recall tools, where every read is checked and recorded.
 *
 * What this file guarantees:
 *   - Only a standing access key can subscribe, and only for its own agent.
 *   - One event per thing that happened, ever: an item being assigned, or one reply from
 *     someone else. The set of events already sent is kept per key on disk, so a retry, a
 *     restart, a refresh or a second subscription cannot send it again.
 *   - Nothing the agent wrote itself causes an event for that agent, an item that waits for
 *     Charles causes none, and both an item and a key have a ceiling. A reply loop between
 *     two models runs into those and stops.
 *   - A revoked key's subscriptions are dropped before anything else is sent.
 *   - Each delivery is written to the access record first. No record, no delivery.
 *   - The webhook must be public HTTPS. Private, local and redirected addresses are refused.
 */

import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import type { KeyScope } from "../engine/access.js";

export const EVENT_NAME = "desk.waiting";
export const MAX_EVENTS_PER_ITEM = 8;
export const MAX_EVENTS_PER_HOUR = 20;
export const MAX_ATTEMPTS = 5;
/** An event the agent has not answered is sent again after this long, this many times at most. */
export const REMIND_AFTER_MS = 10 * 60_000;
export const MAX_REMINDERS = 2;
export const MAX_SUBSCRIPTIONS_PER_KEY = 4;
export const DEFAULT_TTL_MS = 7 * 24 * 3600_000;
export const MAX_TTL_MS = 30 * 24 * 3600_000;
const SENT_KEPT = 2000;
const BODY_LIMIT = 262_144;

/** JSON-RPC error codes: OpenAI's page gives -32015 for a callback that fails its check. */
export const E_INVALID = -32602, E_FORBIDDEN = -32024, E_CALLBACK = -32015;
export class EventError extends Error {
  constructor(readonly code: number, message: string, readonly data?: Record<string, unknown>) { super(message); }
}

export function eventCatalog(): Array<Record<string, unknown>> {
  return [{
    name: EVENT_NAME,
    description: "Something on the shared Sould desk is waiting on you: a new item was addressed to you, or another agent replied on one of your items. Read it with the desk tool (action read, the item id from this event) and answer it there.",
    delivery: ["webhook"],
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    payloadSchema: {
      type: "object",
      properties: {
        item_id: { type: "string", description: "The desk item to read with the desk tool." },
        reason: { type: "string", enum: ["assigned", "reply"], description: "assigned = a new item for you; reply = another agent answered on it." },
        kind: { type: "string", description: "task, review, question or note." },
        title: { type: "string" },
        from: { type: "string", description: "The agent whose writing caused this event." },
        reply_number: { type: "integer", description: "0 for a new item, otherwise which reply this is." },
      },
      required: ["item_id", "reason", "kind", "title", "from", "reply_number"],
      additionalProperties: false,
    },
  }];
}

/** One desk item addressed to an agent, as the daemon reports it for events. */
export interface FeedItem { id: string; kind: string; title: string; author: string; status: string; replies: number; lastReplyAuthor: string }
export interface WaitingEvent { eventId: string; item: string; reason: "assigned" | "reply" | "reminder"; replyNumber: number; from: string; kind: string; title: string }

/**
 * The events an agent is owed for the desk as it stands. An event is owed only for something
 * another agent wrote: the item itself, or the latest reply. Never for the agent's own writing.
 */
export function eventsOwed(agent: string, items: FeedItem[]): WaitingEvent[] {
  const out: WaitingEvent[] = [];
  for (const i of items) {
    if (!/^desk_item:[A-Za-z0-9_]+$/.test(i.id) || i.status === "closed" || i.status === "needs_charles") continue;
    const key = i.id.slice("desk_item:".length);
    const base = { item: i.id, kind: String(i.kind).slice(0, 20), title: String(i.title).slice(0, 200) };
    if (i.replies === 0) {
      if (i.author && i.author !== agent) out.push({ ...base, eventId: `evt_${key}_0`, reason: "assigned", replyNumber: 0, from: i.author });
    } else if (i.lastReplyAuthor && i.lastReplyAuthor !== agent) {
      out.push({ ...base, eventId: `evt_${key}_r${i.replies}`, reason: "reply", replyNumber: i.replies, from: i.lastReplyAuthor });
    }
  }
  return out;
}

/**
 * The reminder owed for an event that was accepted and never answered, or null.
 *
 * 2026-12-13: the receiver accepted wake-ups and its runs then failed or never began, so one
 * delivery was not enough. An event is still in `owed` only while the item waits on the agent,
 * so an answer ends the reminders by itself. A note asks for no answer and an agreed item is
 * settled: neither is reminded. Bounded: MAX_REMINDERS per event, each REMIND_AFTER_MS apart.
 */
export function reminderOwed(ev: WaitingEvent, status: string, sent: Set<string>, sentAt: Record<string, number>, now: number): WaitingEvent | null {
  if (ev.kind === "note" || status === "agreed" || !sent.has(ev.eventId)) return null;
  let last = ev.eventId;
  for (let n = 1; n <= MAX_REMINDERS; n++) {
    const id = `${ev.eventId}_n${n}`;
    if (sent.has(id)) { last = id; continue; }
    const at = sentAt[last];
    if (at === undefined || now - at < REMIND_AFTER_MS) return null;
    return { ...ev, eventId: id, reason: "reminder" };
  }
  return null;
}

export interface Subscription {
  id: string; key: string; agent: string; url: string; secret: string; oldSecret?: string;
  args: string; expiresAt: number; createdAt: number;
}
interface HubFile {
  subs: Record<string, Subscription>;
  /** Per key: every event id already sent or given up on. This is what stops a second delivery. */
  sent: Record<string, string[]>;
  /** Per key: when recent events went out (for the hourly ceiling). */
  times: Record<string, number[]>;
  /** Per event: failed attempts so far. */
  tries: Record<string, number>;
  /** Per event: when it was accepted by a receiver. What a reminder is timed from. */
  sentAt?: Record<string, number>;
}

export interface WebhookResult { status: number; body: string }
export type WebhookPost = (url: string, headers: Record<string, string>, body: string) => Promise<WebhookResult>;
export interface HubDeps {
  post: WebhookPost;
  /** The agent's desk items, from the daemon, asked for under the subscribed key's own scope. */
  feed(agent: string, scope: KeyScope): Promise<FeedItem[]>;
  /** Write one delivery to the access record. Must throw if it was not written. */
  record(scope: KeyScope, agent: string, item: string): Promise<void>;
  /** The key's current scope, or undefined once it is revoked. Read fresh every time. */
  keyScope(name: string): { agent: string; scope: KeyScope } | undefined;
  now?: () => number;
  log?: (msg: string) => void;
  wait?: (ms: number) => Promise<void>;
  /** Largest event body sent, in bytes. Only tests set it. */
  bodyLimit?: number;
}

/** Canonical JSON: the same arguments in any key order give the same text. */
export function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v as object).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(",")}}`;
  return JSON.stringify(v ?? null);
}

function secretBytes(secret: string): Buffer | null {
  if (typeof secret !== "string" || !secret.startsWith("whsec_")) return null;
  const raw = secret.slice(6);
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(raw)) return null;
  const b = Buffer.from(raw, "base64");
  return b.length >= 24 && b.length <= 64 ? b : null;
}

/** Standard Webhooks: HMAC-SHA256 over "id.timestamp.body" with the decoded secret. */
export function sign(secret: string, id: string, timestamp: number, body: string): string {
  const key = secretBytes(secret);
  if (!key) throw new EventError(E_INVALID, "the signing secret is not usable");
  return "v1," + createHmac("sha256", key).update(`${id}.${timestamp}.${body}`).digest("base64");
}

export class EventHub {
  private file: string;
  private ticking = false;
  private now: () => number;
  private say: (msg: string) => void;
  private wait: (ms: number) => Promise<void>;
  constructor(private dir: string, private deps: HubDeps) {
    this.file = join(dir, "subscriptions.json");
    this.now = deps.now ?? Date.now;
    this.say = deps.log ?? (() => {});
    this.wait = deps.wait ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  private read(): HubFile {
    let raw: Partial<HubFile> = {};
    try { if (existsSync(this.file)) raw = JSON.parse(readFileSync(this.file, "utf8")) as Partial<HubFile>; } catch { raw = {}; }
    const obj = <T>(v: unknown): Record<string, T> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, T>) : {});
    return { subs: obj<Subscription>(raw.subs), sent: obj<string[]>(raw.sent), times: obj<number[]>(raw.times), tries: obj<number>(raw.tries), sentAt: obj<number>(raw.sentAt) };
  }
  private write(f: HubFile): void {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    writeFileSync(this.file, JSON.stringify(f), { mode: 0o600 });
    try { chmodSync(this.file, 0o600); } catch { /* best effort where modes do not exist */ }
  }

  list(): Array<Omit<Subscription, "secret" | "oldSecret">> {
    return Object.values(this.read().subs).map(({ secret: _s, oldSecret: _o, ...rest }) => rest);
  }

  private principal(keyName: string | undefined): { key: string; agent: string; scope: KeyScope } {
    const live = keyName ? this.deps.keyScope(keyName) : undefined;
    if (!keyName || !live) throw new EventError(E_FORBIDDEN, "Events are offered only to an access key.");
    if (live.scope.standing !== true) throw new EventError(E_FORBIDDEN, "This access key cannot subscribe to events. Only a standing key can.");
    return { key: keyName, agent: live.agent, scope: live.scope };
  }

  private static subId(key: string, url: string, name: string, args: string): string {
    return "sub_" + createHash("sha256").update([key, url, name, args].join("\n")).digest("hex").slice(0, 24);
  }

  private checkRequest(params: Record<string, unknown>, needSecret: boolean): { url: string; secret: string; args: string } {
    if (params.name !== EVENT_NAME) throw new EventError(E_INVALID, `Unknown event. This server offers ${EVENT_NAME}.`);
    const a = params.arguments ?? {};
    if (!a || typeof a !== "object" || Array.isArray(a) || Object.keys(a as object).length > 0) throw new EventError(E_INVALID, `${EVENT_NAME} takes no arguments.`);
    const d = (params.delivery ?? {}) as Record<string, unknown>;
    if (d.mode !== "webhook") throw new EventError(E_INVALID, `Delivery must be "webhook".`);
    const url = typeof d.url === "string" ? d.url : "";
    let u: URL;
    try { u = new URL(url); } catch { throw new EventError(E_INVALID, "The webhook address is not a URL."); }
    if (u.protocol !== "https:" || u.username || u.password || url.length > 2000) throw new EventError(E_INVALID, "The webhook address must be a plain https address.");
    const secret = typeof d.secret === "string" ? d.secret : "";
    if (needSecret && !secretBytes(secret)) throw new EventError(E_INVALID, "The signing secret must be whsec_ followed by base64 of 24 to 64 bytes.");
    return { url, secret, args: canonical(a) };
  }

  /** events/subscribe: create or refresh. A new address is proved with a signed challenge first. */
  async subscribe(keyName: string | undefined, params: Record<string, unknown>): Promise<{ id: string; refreshBefore: string; cursor: null; truncated: false }> {
    const who = this.principal(keyName);
    const { url, secret, args } = this.checkRequest(params, true);
    const id = EventHub.subId(who.key, url, EVENT_NAME, args);
    const f = this.read();
    const had = f.subs[id];
    const mine = Object.values(f.subs).filter((s) => s.key === who.key);
    if (!had && mine.length >= MAX_SUBSCRIPTIONS_PER_KEY) throw new EventError(E_FORBIDDEN, `This access key already has ${MAX_SUBSCRIPTIONS_PER_KEY} subscriptions. Unsubscribe one first.`);
    if (!had || had.secret !== secret) await this.verifyCallback(id, url, secret);
    const ttlRaw = params.ttlMs;
    const ttl = typeof ttlRaw === "number" && Number.isFinite(ttlRaw) && ttlRaw > 0 ? Math.min(ttlRaw, MAX_TTL_MS) : ttlRaw === null ? MAX_TTL_MS : DEFAULT_TTL_MS;
    const t = this.now();
    const fresh = this.read(); // the check above waited on the network: read again before writing
    fresh.subs[id] = { id, key: who.key, agent: who.agent, url, secret, ...(had && had.secret !== secret ? { oldSecret: had.secret } : {}), args, expiresAt: t + ttl, createdAt: had?.createdAt ?? t };
    this.write(fresh);
    return { id, refreshBefore: new Date(t + ttl).toISOString(), cursor: null, truncated: false };
  }

  /** events/unsubscribe: idempotent, and only ever touches the caller's own subscription. */
  unsubscribe(keyName: string | undefined, params: Record<string, unknown>): Record<string, never> {
    const live = keyName ? this.deps.keyScope(keyName) : undefined;
    if (!keyName || !live) throw new EventError(E_FORBIDDEN, "Events are offered only to an access key.");
    const { url, args } = this.checkRequest(params, false);
    const id = EventHub.subId(keyName, url, EVENT_NAME, args);
    const f = this.read();
    if (f.subs[id]) { delete f.subs[id]; this.write(f); }
    return {};
  }

  private async verifyCallback(subId: string, url: string, secret: string): Promise<void> {
    const challenge = randomBytes(24).toString("base64url");
    const body = JSON.stringify({ type: "verification", challenge });
    const msgId = `msg_verification_${randomBytes(9).toString("base64url")}`;
    const ts = Math.floor(this.now() / 1000);
    let res: WebhookResult;
    try {
      res = await this.deps.post(url, { "Content-Type": "application/json", "webhook-id": msgId, "webhook-timestamp": String(ts), "webhook-signature": sign(secret, msgId, ts, body), "X-MCP-Subscription-Id": subId }, body);
    } catch (e) {
      throw new EventError(E_CALLBACK, "The webhook address could not be reached or is not allowed.", { reason: /timed out|timeout/i.test(String((e as Error).message)) ? "timeout" : "unreachable" });
    }
    let echoed = "";
    try { echoed = String((JSON.parse(res.body) as { challenge?: unknown }).challenge ?? ""); } catch { /* not JSON */ }
    const a = Buffer.from(echoed), b = Buffer.from(challenge);
    if (res.status < 200 || res.status > 299 || a.length !== b.length || !timingSafeEqual(a, b)) throw new EventError(E_CALLBACK, "The webhook address did not answer the challenge.", { reason: "challenge_failed" });
  }

  /** One pass: drop what must be dropped, then send what is owed. Never runs twice at once. */
  async tick(): Promise<{ sent: number; failed: number; dropped: number; refused: number }> {
    // sent = a receiver answered 2xx. refused = turned away for good and never retried. The two are never mixed.
    const out = { sent: 0, failed: 0, dropped: 0, refused: 0 };
    if (this.ticking) return out;
    this.ticking = true;
    try {
      const t = this.now();
      let f = this.read();
      for (const s of Object.values(f.subs)) {
        const live = this.deps.keyScope(s.key);
        // A revoked key, a key that is no longer standing or serves another agent, an expired subscription: gone.
        if (!live || live.scope.standing !== true || live.agent !== s.agent || s.expiresAt <= t) { delete f.subs[s.id]; out.dropped++; }
      }
      if (out.dropped) this.write(f);
      const byKey = new Map<string, Subscription[]>();
      for (const s of Object.values(f.subs)) byKey.set(s.key, [...(byKey.get(s.key) ?? []), s]);
      for (const [key, subs] of byKey) {
        const live = this.deps.keyScope(key)!;
        let owed: WaitingEvent[];
        const statusOf = new Map<string, string>();
        try { const feed = await this.deps.feed(live.agent, { ...live.scope, key }); for (const i of feed) statusOf.set(i.id, String(i.status)); owed = eventsOwed(live.agent, feed); }
        catch (e) { this.say(`events: the desk could not be read for ${key}: ${(e as Error).message}`); continue; }
        // First deliveries before reminders: a reminder must never use up the hour and starve new work.
        { const done = new Set(this.read().sent[key] ?? []); owed.sort((a, b) => Number(done.has(a.eventId)) - Number(done.has(b.eventId))); }
        for (const first of owed) {
          f = this.read();
          const sent = new Set(f.sent[key] ?? []);
          let ev = first;
          if (sent.has(first.eventId)) {
            // Accepted before. If the item still waits on the agent, it may be owed a reminder.
            const at = f.sentAt ?? {};
            if (at[first.eventId] === undefined && !Object.keys(at).some((k) => k.startsWith(`${first.eventId}_n`))) { f.sentAt = { ...at, [first.eventId]: this.now() }; this.write(f); continue; } // sent before times were kept: the clock starts now
            const again = reminderOwed(first, statusOf.get(first.item) ?? "", sent, at, this.now());
            if (!again) continue;
            ev = again;
          }
          // Ceilings. An item that keeps producing events, or a key that is sent too many in an hour, stops here.
          const prefix = ev.eventId.replace(/_(0|r\d+)$/, "_");
          if ([...sent].filter((x) => x.startsWith(prefix)).length >= MAX_EVENTS_PER_ITEM) { this.say(`events: ${ev.item} reached its ceiling of ${MAX_EVENTS_PER_ITEM} events; nothing more is sent for it`); this.mark(key, ev.eventId, false); continue; }
          const recent = (f.times[key] ?? []).filter((x) => x > this.now() - 3600_000);
          if (recent.length >= MAX_EVENTS_PER_HOUR) { this.say(`events: ${key} reached ${MAX_EVENTS_PER_HOUR} events this hour; the rest wait`); break; }
          // The record comes first. If it cannot be written, nothing is sent.
          try { await this.deps.record({ ...live.scope, key }, live.agent, ev.item); }
          catch (e) { this.say(`events: delivery of ${ev.eventId} not recorded, so not sent: ${(e as Error).message}`); out.failed++; continue; }
          let ok = false, never = false, again = false, gone: string[] = [];
          for (const s of subs) {
            if (!this.read().subs[s.id]) continue; // unsubscribed while this pass ran
            const r = await this.deliver(s, ev);
            // One line per subscription: with two of them, "handed" alone does not say which one took it (2026-12-13).
            this.say(`events: ${ev.eventId} to ${s.id.slice(0, 10)}: ${r === "ok" ? "accepted" : r === "gone" ? "subscription gone" : r === "never" ? "refused for good" : "not accepted, will retry"}`);
            if (r === "ok") ok = true;
            if (r === "gone") gone.push(s.id);
            if (r === "never") never = true;
            if (r === "retry") again = true;
          }
          if (gone.length) { const g = this.read(); for (const id of gone) delete g.subs[id]; this.write(g); out.dropped += gone.length; }
          if (ok) { this.mark(key, ev.eventId, true); out.sent++; }
          else if (never && !again) {
            // Too large, or the receiver said so. It will not be tried again, and it is not a delivery.
            this.say(`events: ${ev.eventId} was refused for good and was not delivered`);
            this.mark(key, ev.eventId, false); out.refused++;
          }
          else {
            const g = this.read();
            g.tries[ev.eventId] = (g.tries[ev.eventId] ?? 0) + 1;
            const giveUp = g.tries[ev.eventId]! >= MAX_ATTEMPTS;
            this.write(g);
            out.failed++;
            if (giveUp) { this.say(`events: gave up on ${ev.eventId} after ${MAX_ATTEMPTS} passes`); this.mark(key, ev.eventId, false); }
          }
        }
      }
    } finally { this.ticking = false; }
    return out;
  }

  private mark(key: string, eventId: string, counted: boolean): void {
    const f = this.read();
    f.sent[key] = [...new Set([...(f.sent[key] ?? []), eventId])].slice(-SENT_KEPT);
    if (counted) { f.times[key] = [...(f.times[key] ?? []).filter((x) => x > this.now() - 3600_000), this.now()]; const keep = new Set(Object.values(f.sent).flat()); f.sentAt = Object.fromEntries(Object.entries({ ...(f.sentAt ?? {}), [eventId]: this.now() }).filter(([k]) => keep.has(k) || k === eventId).slice(-SENT_KEPT)); }
    delete f.tries[eventId];
    this.write(f);
  }

  /** One event to one subscription: the same id and body on every attempt, a fresh timestamp and signature. */
  private async deliver(s: Subscription, ev: WaitingEvent): Promise<"ok" | "retry" | "gone" | "never"> {
    const body = JSON.stringify({
      eventId: ev.eventId, name: EVENT_NAME, timestamp: new Date(this.now()).toISOString(),
      data: { item_id: ev.item, reason: ev.reason, kind: ev.kind, title: ev.title, from: ev.from, reply_number: ev.replyNumber },
      cursor: null,
    });
    if (Buffer.byteLength(body) > (this.deps.bodyLimit ?? BODY_LIMIT)) return "never";
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt) await this.wait(1000 * 4 ** (attempt - 1));
      const ts = Math.floor(this.now() / 1000);
      const sig = [sign(s.secret, ev.eventId, ts, body), ...(s.oldSecret ? [sign(s.oldSecret, ev.eventId, ts, body)] : [])].join(" ");
      try {
        const r = await this.deps.post(s.url, { "Content-Type": "application/json", "webhook-id": ev.eventId, "webhook-timestamp": String(ts), "webhook-signature": sig, "X-MCP-Subscription-Id": s.id }, body);
        if (r.status >= 200 && r.status <= 299) return "ok";
        if (r.status === 410) return "gone";
        if (r.status === 413) return "never";
        if (r.status >= 400 && r.status < 500 && r.status !== 408 && r.status !== 429) { this.say(`events: receiver answered ${r.status} for ${ev.eventId}`); return "retry"; }
      } catch (e) { this.say(`events: delivery attempt failed: ${(e as Error).message.slice(0, 120)}`); }
    }
    return "retry";
  }
}

/** Is this address one the gateway must never post to? Loopback, private, link-local, and the like. */
export function isPrivateAddress(ip: string): boolean {
  const v = isIP(ip);
  if (v === 4) {
    const [a, b] = ip.split(".").map(Number) as [number, number];
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19)) || a >= 224;
  }
  if (v === 6) {
    const x = ip.toLowerCase();
    const mapped = x.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPrivateAddress(mapped[1]!);
    return x === "::" || x === "::1" || x.startsWith("fc") || x.startsWith("fd") || x.startsWith("fe8") || x.startsWith("fe9") || x.startsWith("fea") || x.startsWith("feb") || x.startsWith("ff") || x.startsWith("::ffff:") || x.startsWith("64:ff9b:") || x.startsWith("2001:db8:");
  }
  return true;
}

/**
 * The real webhook post: public HTTPS only. The name is resolved here, every address it
 * resolves to must be public, and the connection is made to the checked address while the
 * certificate is still verified against the name. A redirect is an error, not followed.
 */
export const safePost: WebhookPost = async (url, headers, body) => {
  const u = new URL(url);
  if (u.protocol !== "https:") throw new Error("not https");
  const host = u.hostname.replace(/^\[|\]$/g, "");
  const addrs = isIP(host) ? [{ address: host, family: isIP(host) }] : await dnsLookup(host, { all: true });
  if (addrs.length === 0 || addrs.some((a) => isPrivateAddress(a.address))) throw new Error("the webhook address is not a public address");
  const pick = addrs[0]!;
  return new Promise<WebhookResult>((resolve, reject) => {
    const req = httpsRequest({
      host, servername: isIP(host) ? undefined : host, port: u.port || 443, path: u.pathname + u.search, method: "POST",
      headers: { ...headers, "Content-Length": Buffer.byteLength(body) },
      // Node asks for either one address or a list, depending on its version and options. Either way it gets only the checked one.
      lookup: (_h: string, o: { all?: boolean } | undefined, cb: (e: Error | null, a: unknown, f?: number) => void) =>
        (o && o.all ? cb(null, [{ address: pick.address, family: pick.family }]) : cb(null, pick.address, pick.family)),
      timeout: 10_000,
    } as never, (res) => {
      const status = res.statusCode ?? 0;
      if (status >= 300 && status < 400) { res.resume(); reject(new Error(`the webhook answered with a redirect (${status})`)); return; }
      const chunks: Buffer[] = []; let size = 0;
      res.on("data", (c: Buffer) => { size += c.length; if (size <= 65_536) chunks.push(c); });
      res.on("end", () => resolve({ status, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("timeout", () => req.destroy(new Error("timed out")));
    req.on("error", reject);
    req.end(body);
  });
};
