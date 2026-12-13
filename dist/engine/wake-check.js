/**
 * The waker's rules about the desk (Sould 1.0), kept apart from the code that starts sessions
 * so the daemon and the gateway judge by the same words.
 *
 * A request is one thing another agent wrote that the local agent has not answered: a new
 * item sent to it (request 0), or a reply numbered n. It is tracked by that number, never by
 * "who wrote last", so a request that arrives while an answer to an earlier one is being
 * written is not lost behind that answer.
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { UNATTENDED_CLOSED_STATES } from "../shared/unattended.js";
import { deskFeedLocal } from "./desk.js";
/** The number of the local agent's newest reply on the item, 0 if it has not replied. */
export function lastOwnReply(agent, i) {
    for (let n = i.replyAuthors.length; n >= 1; n--)
        if (i.replyAuthors[n - 1] === agent)
            return n;
    return 0;
}
/**
 * What is waiting on the local agent: per open item, the newest writing by somebody else that
 * comes after the agent's own newest reply. Agreed, closed and owner-wait items give nothing.
 */
export function pendingRequests(agent, items) {
    const out = [];
    for (const i of items) {
        if (!/^desk_item:[A-Za-z0-9_]+$/.test(i.id) || UNATTENDED_CLOSED_STATES.has(i.status))
            continue;
        const key = i.id.slice("desk_item:".length);
        const mine = lastOwnReply(agent, i);
        const base = { item: i.id, kind: String(i.kind).slice(0, 20), title: String(i.title).slice(0, 200), afterUnattended: mine > 0 && i.unattendedReplies.includes(mine) };
        let newest = 0, from = "";
        for (let n = i.replyAuthors.length; n > mine; n--) {
            const a = i.replyAuthors[n - 1];
            if (a && a !== agent) {
                newest = n;
                from = a;
                break;
            }
        }
        if (newest)
            out.push({ ...base, eventId: `evt_${key}_r${newest}`, request: newest, from });
        else if (mine === 0 && i.replyAuthors.length === 0 && i.author && i.author !== agent && i.to === agent)
            out.push({ ...base, eventId: `evt_${key}_0`, request: 0, from: i.author });
    }
    return out;
}
/** Was the request answered by the local agent after it was made? Only a later reply counts, never an old one. */
export function answeredAfter(agent, i, request) {
    return Boolean(i && lastOwnReply(agent, i) > request);
}
/** Replies by others numbered above the request and below the local agent's answer: they came in while it was being written. */
export function arrivedDuring(agent, i, request) {
    if (!i)
        return [];
    const mine = lastOwnReply(agent, i);
    const out = [];
    for (let n = request + 1; n < mine; n++) {
        const a = i.replyAuthors[n - 1];
        if (a && a !== agent)
            out.push(n);
    }
    return out;
}
export function stopFile(env = process.env) {
    return join(env.SOULD_GATEWAY_DIR ?? join(homedir(), ".sould", "gateway"), "wake-stop");
}
/** Why an unattended reply to this request must not be sent now, or null when it may. Asked at the moment of replying. */
export function replyNotWanted(agent, i, request, stopped = existsSync(stopFile())) {
    if (stopped)
        return "unattended sessions have been stopped (the stop file exists)";
    if (!i)
        return "the item is closed or gone";
    if (UNATTENDED_CLOSED_STATES.has(i.status))
        return `the item is now ${i.status}`;
    if (request > i.replyAuthors.length)
        return "the request this session was started for is not on the item";
    if (answeredAfter(agent, i, request))
        return `${agent} has already answered after this request`;
    return null;
}
export async function wakeState(store) {
    const rows = await store.queryFirst(`SELECT stopped, generation FROM wake_state:main`);
    return { stopped: rows[0]?.stopped === true, generation: Number(rows[0]?.generation ?? 0) };
}
export async function wakeSetStopped(store, stopped) {
    await store.queryExec(`UPSERT wake_state:main SET stopped = $stopped, generation = (generation ?? 0) + 1, updated_at = time::now()`, { stopped });
    return wakeState(store);
}
/** The state after taking the stop file into account: a stop file that the row does not know yet is committed to the row now. */
export async function wakeStateSynced(store, fileExists = existsSync(stopFile())) {
    const st = await wakeState(store);
    return fileExists && !st.stopped ? wakeSetStopped(store, true) : st;
}
/**
 * What the daemon answers an unattended session before each read: may it go on, and how long
 * is the thread now. The generation is the one the session was started with, never a fresh
 * one: after a stop or a resume the old session is told no, and it is given no new number.
 */
export async function wakeCheck(store, agent, item, request, generation, fileExists = existsSync(stopFile())) {
    const st = await wakeStateSynced(store, fileExists);
    if (st.generation !== generation)
        return { ok: false, error: "unattended sessions were stopped or resumed after this session was started" };
    const found = (await deskFeedLocal(store, agent)).find((i) => i.id === item);
    const no = replyNotWanted(agent, found, request, st.stopped);
    return no ? { ok: false, error: no } : { ok: true, revision: found.replies };
}
