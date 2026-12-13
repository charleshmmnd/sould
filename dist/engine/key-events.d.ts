/**
 * The daemon's side of events for a standing access key (Sould 1.0). The gateway asks two
 * things: what is on the desk for this key's agent (ids, titles, who wrote last; no bodies),
 * and to write one delivery to the access record. Both are answered only for a scope that is
 * standing and carries its agent. A plain, damaged or missing scope gets nothing.
 */
import { type AccessLogStore } from "./access-log.js";
import { type DeskFeedItem, type DeskStore } from "./desk.js";
export declare function keyEvents(store: AccessLogStore & DeskStore, env: Record<string, unknown>): Promise<{
    ok: boolean;
    error?: string;
    items?: DeskFeedItem[];
}>;
