/**
 * owner_approval MCP tool, and the one check every tool uses before it acts in Charles's name.
 * The rules live in src/engine/owner.ts. An agent can ask, look and list here. It cannot decide:
 * deciding takes the owner's passphrase and happens on the owner page.
 */

import { readKeyAccess, keyAccessLine, type AccessLogStore } from "../engine/access-log.js";
import { homedir } from "node:os";
import { join } from "node:path";
import type { GlobalPluginState, SessionState } from "../engine/state.js";
import { accessFor } from "../engine/access.js";
import {
  APPROVAL_KINDS, OwnerError, OwnerKey, approvalDecide, approvalLine, approvalList, approvalRead, approvalRedeem, approvalRequest, approvalUse,
  type ApprovalKind, type ApprovalStatus, type OwnerStore,
} from "../engine/owner.js";

type ToolResult = { content: Array<{ type: "text"; text: string }> };
const say = (text: string): ToolResult => ({ content: [{ type: "text", text }] });

let key: OwnerKey | null = null;
/** One key object per process, so wrong tries are counted across calls. */
export function ownerKey(): OwnerKey {
  if (!key) key = new OwnerKey(process.env.SOULD_OWNER_DIR || join(homedir(), ".sould", "owner"));
  return key;
}
/** Tests only. */
export function setOwnerKeyForTests(k: OwnerKey | null): void { key = k; }

export const OWNER_PAGE_HINT = "Charles answers on the owner page of the Sould gateway (http://127.0.0.1:19780/owner on his computer).";

export interface OwnerCheck { confirmed: boolean; approvalId?: string; note?: string }

/**
 * Called by a tool that can act in Charles's name. With an approval id, the approval is checked
 * against exactly what the tool is about to do and spent (an OwnerError stops the tool). Without
 * one, nothing is confirmed, and a bare claim is answered with how to get a real approval.
 */
export async function ownerCheck(
  state: GlobalPluginState, session: SessionState, args: Record<string, unknown>, kind: ApprovalKind, content: Record<string, unknown>,
): Promise<OwnerCheck> {
  const id = typeof args.approval_id === "string" ? args.approval_id.trim() : "";
  if (id) {
    const a = await approvalUse(state.store as unknown as OwnerStore, session.agent || "unknown", id, kind, content);
    return { confirmed: true, approvalId: a.id };
  }
  const claimed = args.charles_confirmed === true || (typeof args.charles_said === "string" && args.charles_said.trim().length > 0);
  return claimed
    ? { confirmed: false, note: `Not marked as confirmed by Charles: a claim is not an approval. Ask with owner_approval (action "request", kind "${kind}", the same content), wait for him to approve it, then pass approval_id.` }
    : { confirmed: false };
}

export async function handleOwnerApproval(state: GlobalPluginState, session: SessionState, args: Record<string, unknown>): Promise<ToolResult> {
  const store = state.store as unknown as OwnerStore;
  if (!store.isAvailable()) return say("The memory database is not reachable, so approvals cannot be read or written right now.");
  const action = String(args.action ?? "list");
  // An agent outside this machine sees only its own requests: a request quotes what it asks about.
  const restricted = !accessFor(session.agent).all;
  try {
    switch (action) {
      case "request": {
        if (restricted && (args.kind === "issue_key" || args.kind === "connect_app")) return say("Owner approval: only an agent on the owner's machine can ask for a key or a connection.");
        const a = await approvalRequest(store, session.agent || "", args);
        if (a.kind === "issue_key") return say(`Asked. Nothing is issued yet.\n${approvalLine(a)}\nCharles will read exactly this:\n${a.shown}\n${OWNER_PAGE_HINT}\nWhen he has approved it, the key is made with: sh scripts/sould-gateway.sh --issue-key ${a.id}`);
        const setup = ownerKey().isSet() ? "" : "\nNo owner passphrase is set yet. Charles sets it once on the owner page before he can answer.";
        return say(`Asked. Nothing is approved yet.\n${approvalLine(a)}\nCharles will read exactly this:\n${a.shown}\n${OWNER_PAGE_HINT}${setup}\nWhen he has approved it, pass approval_id "${a.id}" to the tool that does the action.`);
      }
      case "status": {
        const a = await approvalRead(store, args.id ?? args.approval_id);
        if (restricted && a.requested_by !== session.agent) return say(`Owner approval: ${a.id} was not asked by ${session.agent}.`);
        return say(`${approvalLine(a)}\n${a.shown}`);
      }
      case "list": {
        const status = (["pending", "granted", "denied", "used", "all"].includes(String(args.status)) ? String(args.status) : "pending") as ApprovalStatus | "all";
        const items = (await approvalList(store, status)).filter((a) => !restricted || a.requested_by === session.agent);
        if (items.length === 0) return say(`No approvals with status ${status}.`);
        return say([`${items.length} approval ${items.length === 1 ? "request" : "requests"} (${status}):`, ...items.map(approvalLine)].join("\n"));
      }
      default:
        return say(`Unknown owner_approval action "${action}". Use request, status or list. Kinds: ${APPROVAL_KINDS.join(", ")}. Only Charles can approve, on the owner page.`);
    }
  } catch (e) {
    if (e instanceof OwnerError) return say(`Owner approval: ${e.message}`);
    throw e;
  }
}

/**
 * The owner page's calls, made by the gateway over the local daemon connection. Every one that
 * reads or changes anything takes the passphrase, and it is checked here.
 */
export async function handleOwnerPage(state: GlobalPluginState, _session: SessionState, params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const store = state.store as unknown as OwnerStore;
  const k = ownerKey();
  const op = String(params.op ?? "");
  try {
    if (op === "state") return { ok: true, set: k.isSet(), locked_ms: k.lockedFor() };
    if (op === "set_passphrase") {
      k.set(String(params.next ?? ""), String(params.current ?? ""));
      return { ok: true, set: true, fingerprint: k.fingerprint(), set_at: k.setAt() };
    }
    if (op === "open") {
      if (!k.isSet()) return { ok: false, error: "No owner passphrase is set yet." };
      if (k.lockedFor() > 0) return { ok: false, error: "Too many wrong passphrases. Locked for a few minutes." };
      if (!k.check(String(params.passphrase ?? ""))) return { ok: false, error: "That is not the owner's passphrase." };
      if (!store.isAvailable()) return { ok: false, error: "The memory database is not reachable right now." };
      const pending = await approvalList(store, "pending");
      const recent = (await approvalList(store, "all")).filter((a) => a.status !== "pending").slice(0, 15);
      return { ok: true, pending, recent, fingerprint: k.fingerprint(), set_at: k.setAt() };
    }
    if (op === "decide") {
      const a = await approvalDecide(store, k, { id: params.id, decision: params.decision, passphrase: params.passphrase });
      return { ok: true, approval: a };
    }
    if (op === "redeem") {
      const out = await approvalRedeem(store, "gateway", params.id, String(params.kind ?? "") as ApprovalKind);
      return { ok: true, approval: out.approval, content: out.content };
    }
    if (op === "key_log") {
      const rows = await readKeyAccess(store as unknown as AccessLogStore, String(params.key ?? ""), 100);
      return { ok: true, lines: rows.map(keyAccessLine) };
    }
    if (op === "grant_now") {
      // One step for the gateway's own "connect this app" page: the request and the owner's answer together.
      const a = await approvalRequest(store, "gateway", { ...(params.args as Record<string, unknown> ?? {}), kind: params.kind });
      const g = await approvalDecide(store, k, { id: a.id, decision: "approve", passphrase: params.passphrase });
      const used = await approvalUse(store, "gateway", g.id, g.kind, (params.args as Record<string, unknown>) ?? {});
      return { ok: true, approval: used };
    }
    return { ok: false, error: `unknown owner page call "${op}"` };
  } catch (e) {
    if (e instanceof OwnerError) return { ok: false, error: e.message };
    throw e;
  }
}
