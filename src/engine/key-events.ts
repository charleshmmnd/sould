/**
 * The daemon's side of events for a standing access key (Sould 1.0). The gateway asks two
 * things: what is on the desk for this key's agent (ids, titles, who wrote last; no bodies),
 * and to write one delivery to the access record. Both are answered only for a scope that is
 * standing and carries its agent. A plain, damaged or missing scope gets nothing.
 */

import { cleanScope } from "./access.js";
import { recordDelivery, type AccessLogStore } from "./access-log.js";
import { deskFeed, type DeskFeedItem, type DeskStore } from "./desk.js";
import { cleanIdentityToken } from "../shared/agent-identity.js";

export async function keyEvents(store: AccessLogStore & DeskStore, env: Record<string, unknown>): Promise<{ ok: boolean; error?: string; items?: DeskFeedItem[] }> {
  const scope = cleanScope(env.scope ?? {})!;
  const agent = cleanIdentityToken(env.agent) || "";
  if (scope.standing !== true || !agent) return { ok: false, error: "not a standing key" };
  if (env.op === "feed") return { ok: true, items: await deskFeed(store, agent) };
  if (env.op === "record") {
    const item = typeof env.item === "string" ? env.item : "";
    if (!/^desk_item:[A-Za-z0-9_]+$/.test(item)) return { ok: false, error: "not a desk item" };
    await recordDelivery(store, scope, agent, item);
    return { ok: true };
  }
  return { ok: false, error: "Use op feed or record." };
}
