/**
 * The access record for scoped keys (Sould 1.0).
 *
 * Every call made on an access key is written here before its answer goes out: which key,
 * which agent, which tool and action, what it was aimed at, what it was handed, and whether
 * it was allowed. If the record cannot be written, the answer is withheld. A read nobody can
 * account for later is a read that should not have happened.
 */

import { keyTools, type KeyScope } from "./access.js";

export interface AccessLogStore {
  isAvailable(): boolean;
  queryFirst<T>(sql: string, bindings?: Record<string, unknown>): Promise<T[]>;
}

export interface KeyAccess {
  key: string;
  agent: string;
  tool: string;
  action: string;
  target: string;
  outcome: "allowed" | "refused";
  returned: string[];
  at?: unknown;
}

const short = (v: unknown, max: number): string => (typeof v === "string" ? v.trim().slice(0, max) : "");

/** Build the record for one call from what was asked and what came back. */
export function keyAccessEntry(scope: KeyScope, agent: string, tool: string, args: Record<string, unknown>, result: unknown, refusedOutright = false): KeyAccess {
  const details = (result && typeof result === "object" ? (result as { details?: unknown }).details : null) as { access?: string; ids?: unknown } | null;
  const ids = Array.isArray(details?.ids) ? (details!.ids as unknown[]).filter((v): v is string => typeof v === "string").slice(0, 60) : [];
  return {
    key: scope.key ?? "unnamed",
    agent: agent || "unknown",
    tool,
    action: short(args.action, 20) || (tool === "recall" ? "recall" : ""),
    target: short(args.id, 80),
    outcome: refusedOutright || details?.access === "refused" ? "refused" : "allowed",
    returned: ids,
  };
}

export async function writeKeyAccess(store: AccessLogStore, entry: KeyAccess): Promise<void> {
  if (!store.isAvailable()) throw new Error("the memory database is not reachable");
  const rows = await store.queryFirst<{ id: unknown }>(`CREATE key_access CONTENT $entry RETURN id`, { entry });
  if (!rows[0]) throw new Error("the access record was not saved");
}

export async function readKeyAccess(store: AccessLogStore, key: string, limit = 50): Promise<KeyAccess[]> {
  const n = Math.max(1, Math.min(200, Math.floor(limit) || 50));
  const named = /^[a-z0-9][a-z0-9-]{2,39}$/.test(key);
  return store.queryFirst<KeyAccess>(
    `SELECT key, agent, tool, action, target, outcome, returned, at FROM key_access ${named ? "WHERE key = $key " : ""}ORDER BY at DESC LIMIT ${n}`,
    named ? { key } : {});
}

export function keyAccessLine(e: KeyAccess): string {
  const at = e.at instanceof Date ? e.at.toISOString() : String(e.at ?? "").replace(/^d'|'$/g, "");
  return `${at.slice(0, 19).replace("T", " ")} UTC  ${e.key}  ${e.agent}  ${e.tool}${e.action && e.action !== e.tool ? " " + e.action : ""}${e.target ? " " + e.target : ""}  ${e.outcome}${e.returned?.length ? "  handed: " + e.returned.join(", ") : ""}`;
}

/**
 * A call the gateway turned away before any tool ran (a tool the key does not have). It is
 * written to the record all the same: what a key tried is part of what it did.
 */
export async function recordRefused(store: AccessLogStore, scope: KeyScope, agent: string, tool: string, args: Record<string, unknown>): Promise<void> {
  await writeKeyAccess(store, keyAccessEntry(scope, agent, short(tool, 40) || "unknown", args, null, true));
}

/** An event sent to a key's subscriber: it hands over an item's id and title, so it is on the record like any read. */
export async function recordDelivery(store: AccessLogStore, scope: KeyScope, agent: string, item: string): Promise<void> {
  await writeKeyAccess(store, { key: scope.key ?? "unnamed", agent: agent || "unknown", tool: "event", action: "deliver", target: short(item, 80), outcome: "allowed", returned: [short(item, 80)] });
}

/** A file handed over on a key (or a refused attempt): on the record like any other call. No address, no bytes. */
export async function recordFile(store: AccessLogStore, scope: KeyScope, agent: string, item: string, slot: string, how: string): Promise<void> {
  // "attempt" is written before the fetch; "kept", "duplicate" or "not kept" says how it ended. Only "kept" means a file was stored.
  const action = how === "refused" ? "receive" : how;
  await writeKeyAccess(store, { key: scope.key ?? "unnamed", agent: agent || "unknown", tool: "file", action, target: short(`${item} ${slot}`.trim(), 140), outcome: how === "refused" || how === "not kept" ? "refused" : "allowed", returned: how === "kept" ? [short(`${item} ${slot}`, 140)] : [] });
}

/** What goes back in place of an answer whose record could not be written. */
export const UNRECORDED = "This access key's call could not be recorded, so nothing was returned. Try again shortly.";

/**
 * One call on an access key, start to finish: a tool outside the key's two is refused without
 * running, the call is written to the access record, and only then does the answer go out.
 * If the record cannot be written, the answer is withheld.
 */
export async function scopedCall(
  store: AccessLogStore, scope: KeyScope, agent: string, tool: string, args: Record<string, unknown>,
  run: () => Promise<unknown>, onError: (msg: string, err: unknown) => void = () => {},
): Promise<unknown> {
  const allowed = keyTools(scope);
  const outside = !allowed.has(tool);
  let out: unknown = { content: [{ type: "text", text: `This access key does not include the ${tool} tool. It can use: ${[...allowed].join(", ")}.` }] };
  if (!outside) {
    try { out = await run(); }
    catch (err) {
      onError("toolCall failed", err);
      out = { content: [{ type: "text", text: `Tool ${tool} failed: ${err instanceof Error ? err.message : String(err)}` }], details: { access: "refused" } };
    }
  }
  try { await writeKeyAccess(store, keyAccessEntry(scope, agent, tool, args, out, outside)); }
  catch (err) {
    onError("key access not recorded", err);
    return { content: [{ type: "text", text: UNRECORDED }] };
  }
  // The answer that goes out is the text alone, marked as recorded. The gateway passes on
  // nothing from a key call that lacks the mark.
  return { content: (out as { content?: unknown }).content, recorded: true };
}
