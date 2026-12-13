/**
 * The Command Center's reading of the system (Sould 1.0).
 *
 * One call gathers what the page shows, from records only. Each source is read by itself and
 * answers with its own state: a source that could not be read says so and carries no numbers,
 * so an outage is never drawn as "nothing pending". Nothing here is estimated, and nothing is
 * a percentage of progress.
 *
 * Two depths. Without the owner's session: counts and the machine's health, nothing that
 * quotes a title, a request or evidence. With it: the details.
 *
 * It reads. It changes nothing.
 */

import { accessFor, mayRead } from "./access.js";
import { DESK_MAX_ROUNDS, type DeskItem, type DeskStore } from "./desk.js";
import { OBLIGATION_OWED, UNVERIFIED_ALERT_MS, askedBy, unverifiedSince, type Obligation, type ObligationEvent } from "./obligations.js";
import { readMachine, type MachineReading } from "./resources.js";

import { readReadings, span, type ReadingRow, type ReadingKind } from "./readings.js";

export type CenterStore = DeskStore;

/** One source's answer: read, with its data, or not read, with why. */
export type Source<T> = ({ ok: true; at: string } & T) | { ok: false; at: string; error: string };

export interface CenterNeed { kind: "approval" | "desk" | "obligation" | "waker" | "machine" | "reading"; id?: string; text: string; since?: string; next: string }
export interface CenterDeskRow { id: string; kind: string; title: string; status: string; author: string; to: string; rounds: number; replies: number; lastBy: string; turn: string; updated: string; obligation?: string }
export interface CenterObligationRow { id: string; title: string; status: string; owner: string; askedBy: string; verifier: string; revision: number; updated: string; unverifiedSince: string; overdue: boolean; last?: { what: string; by: string; at: string; evidence: string }; review?: string }
/** How long an outside agent may leave work it was told about unread before the owner is shown it. */
export const SILENT_AFTER_MS = 10 * 60_000;

export interface CenterAgentRow { agent: string; lastDeskWrite: string; openForIt: number; owes: number; toVerify: number; lastKeyCall: string; lastTold: string }

export interface CenterSnapshot {
  at: string;
  detail: boolean;
  approvals: Source<{ pending: number; rows?: Array<{ id: string; kind: string; shown: string; note: string; by: string; asked: string }> }>;
  desk: Source<{ open: number; plain: number; needsCharles: number; reviews: number; disputed: number; agreed: number; rows?: CenterDeskRow[]; done?: CenterDeskRow[] }>;
  obligations: Source<{ owed: number; open: number; reopened: number; claimed: number; overdue: number; verified: number; dropped: number; rows?: CenterObligationRow[]; done?: CenterObligationRow[] }>;
  agents: Source<{ rows: CenterAgentRow[] }>;
  memory: Source<{ total: number; byAuthor: Array<{ author: string; n: number }>; disputed: number; corrections7d: number }>;
  waker: Source<{ stopped: boolean; generation: number }>;
  machine: Source<{ reading: MachineReading }>;
  /** What local jobs reported about things Sould cannot measure itself: a server, a GPU job, a deploy, a backup. */
  readings: Source<{ fresh: number; warn: number; stale: number; unreadable: number; missing: number; skipped: number; rows: Array<Pick<ReadingRow, "id" | "name" | "kind" | "state" | "at" | "ageS" | "goodForS"> & Partial<ReadingRow>> }>;
  needs: CenterNeed[];
  /** Sources that are part of the plan and have no reading inside Sould. Said, never faked. */
  notConnected: string[];
}

const iso = (v: unknown): string => {
  const s = v instanceof Date ? v.toISOString() : String(v ?? "");
  return /^\d{4}-\d{2}-\d{2}T/.test(s) ? s : "";
};
const cut = (s: unknown, n: number): string => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);

async function source<T>(run: () => Promise<T>): Promise<Source<T>> {
  const at = new Date().toISOString();
  try { return { ok: true, at, ...(await run()) }; }
  catch (e) { return { ok: false, at, error: cut((e as Error)?.message ?? e, 200) || "could not be read" }; }
}

function deskRow(i: DeskItem & { obligation?: unknown }): CenterDeskRow {
  const last = i.replies.length ? i.replies[i.replies.length - 1]! : undefined;
  const lastBy = last ? String(last.author ?? "") : i.author;
  // Whose move it is: Charles when it waits for him; otherwise the side that did not write last.
  const turn = i.status === "needs_charles" ? "charles" : i.status === "agreed" ? i.author : lastBy === i.author ? (i.to || "anyone") : i.author;
  return {
    id: i.id, kind: i.kind, title: cut(i.title, 160), status: i.status, author: i.author, to: i.to ?? "", rounds: Number(i.rounds ?? 0),
    replies: i.replies.length, lastBy, turn, updated: iso(i.updated_at), obligation: typeof i.obligation === "string" ? i.obligation : undefined,
  };
}

function obligationRow(o: Obligation, now: number): CenterObligationRow {
  const since = unverifiedSince(o);
  const last: ObligationEvent | undefined = o.history[o.history.length - 1];
  return {
    id: o.id, title: cut(o.title, 160), status: o.status, owner: o.owner, askedBy: askedBy(o), verifier: o.verifier ?? "", revision: o.revision,
    updated: iso(o.updated_at), unverifiedSince: since ? new Date(since).toISOString() : "", overdue: o.status === "claimed_done" && since > 0 && now - since >= UNVERIFIED_ALERT_MS,
    last: last ? { what: last.what, by: last.by, at: last.at, evidence: cut(last.evidence ?? last.note ?? "", 400) } : undefined,
    review: o.review_item,
  };
}

const DAY = 24 * 3600_000;

export async function centerSnapshot(store: CenterStore, opts: { detail?: boolean; now?: number; machine?: () => MachineReading; keyAgents?: string[]; readingsDir?: string } = {}): Promise<CenterSnapshot> {
  const detail = opts.detail === true;
  const now = opts.now ?? Date.now();
  const rows = <T>(sql: string, bind?: Record<string, unknown>) => {
    if (!store.isAvailable()) throw new Error("the memory database is not reachable");
    return store.queryFirst<T>(sql, bind);
  };

  const deskItems: Array<DeskItem & { obligation?: unknown }> = [];
  const owedAll: Obligation[] = [];

  const approvals = await source(async () => {
    const list = await rows<Record<string, unknown>>(`SELECT * FROM owner_approval WHERE status = 'pending' ORDER BY created_at DESC LIMIT 50`);
    const live = list.filter((a) => Number(a.expires_at ?? 0) === 0 || Number(a.expires_at) > now);
    return {
      pending: live.length,
      ...(detail ? { rows: live.map((a) => ({ id: String(a.id), kind: String(a.kind ?? ""), shown: cut(a.shown, 1200), note: cut(a.note, 400), by: String(a.requested_by ?? ""), asked: iso(a.created_at) })) } : {}),
    };
  });

  const desk = await source(async () => {
    const list = (await rows<Record<string, unknown>>(`SELECT * FROM desk_item WHERE status != 'closed' ORDER BY updated_at DESC LIMIT 100`))
      .map((r) => ({ ...(r as unknown as DeskItem), id: String(r.id), replies: Array.isArray(r.replies) ? r.replies : [], rounds: Number(r.rounds ?? 0) })) as Array<DeskItem & { obligation?: unknown }>;
    deskItems.push(...list);
    const closed = detail ? (await rows<Record<string, unknown>>(`SELECT * FROM desk_item WHERE status = 'closed' AND updated_at > $since ORDER BY updated_at DESC LIMIT 20`, { since: new Date(now - DAY) }))
      .map((r) => deskRow({ ...(r as unknown as DeskItem), id: String(r.id), replies: Array.isArray(r.replies) ? r.replies : [], obligation: r.obligation })) : [];
    const live = list.filter((i) => i.status !== "agreed");
    // A review that belongs to an obligation is counted with the obligation, not twice, and its
    // closing (a reopen closes it) is not something settled.
    const own = (i: { obligation?: unknown }) => typeof i.obligation !== "string";
    return {
      open: live.length,
      plain: live.filter(own).length,
      needsCharles: list.filter((i) => i.status === "needs_charles").length,
      reviews: live.filter((i) => i.kind === "review").length,
      disputed: live.filter((i) => i.kind === "review" && Number(i.rounds) > 0).length,
      agreed: list.filter((i) => i.status === "agreed" && own(i)).length,
      ...(detail ? { rows: live.map(deskRow), done: [...list.filter((i) => i.status === "agreed" && own(i)).map(deskRow), ...closed.filter((r) => !r.obligation)] } : {}),
    };
  });

  const obligations = await source(async () => {
    const list = (await rows<Record<string, unknown>>(`SELECT * FROM obligation ORDER BY updated_at DESC LIMIT 300`)).map((r) => {
      const history = Array.isArray(r.history) ? (r.history as ObligationEvent[]) : [];
      return { ...(r as unknown as Obligation), id: String(r.id), history, revision: history.length, privacy: String(r.privacy ?? "business") };
    });
    const owed = list.filter((o) => OBLIGATION_OWED.includes(o.status));
    owedAll.push(...owed);
    const all = owed.map((o) => obligationRow(o, now));
    return {
      owed: owed.length,
      open: owed.filter((o) => o.status === "open").length,
      reopened: owed.filter((o) => o.status === "reopened").length,
      claimed: owed.filter((o) => o.status === "claimed_done").length,
      overdue: all.filter((o) => o.overdue).length,
      verified: list.filter((o) => o.status === "verified").length,
      dropped: list.filter((o) => o.status === "dropped").length,
      ...(detail ? { rows: all, done: list.filter((o) => o.status === "verified").slice(0, 20).map((o) => obligationRow(o, now)) } : {}),
    };
  });

  const agents = await source(async () => {
    const keyCalls = await rows<{ agent?: string; at?: unknown; tool?: string }>(`SELECT agent, tool, at FROM key_access ORDER BY at DESC LIMIT 400`).catch(() => []);
    const names = new Set<string>();
    for (const i of deskItems) { names.add(i.author); if (i.to) names.add(i.to); for (const r of i.replies) names.add(String(r.author ?? "")); }
    for (const o of owedAll) { names.add(o.owner); if (o.verifier) names.add(o.verifier); }
    names.delete(""); names.delete("charles");
    const out: CenterAgentRow[] = [...names].sort().map((agent) => {
      let lastWrite = "";
      for (const i of deskItems) {
        if (i.author === agent && iso(i.created_at) > lastWrite) lastWrite = iso(i.created_at);
        for (const r of i.replies) if (r.author === agent && String(r.at ?? "") > lastWrite) lastWrite = String(r.at);
      }
      return {
        agent, lastDeskWrite: lastWrite,
        openForIt: deskItems.filter((i) => i.status !== "agreed" && i.status !== "needs_charles" && deskRow(i).turn === agent).length,
        owes: owedAll.filter((o) => o.owner === agent && o.status !== "claimed_done").length,
        toVerify: owedAll.filter((o) => o.status === "claimed_done" && o.verifier === agent).length,
        // A wake-up event sent TO the agent is on the same record; it is not something the agent did.
        lastKeyCall: iso(keyCalls.find((k) => k.agent === agent && k.tool !== "event")?.at),
        lastTold: iso(keyCalls.find((k) => k.agent === agent && k.tool === "event")?.at),
      };
    });
    return { rows: out };
  });

  const memory = await source(async () => {
    const by = await rows<{ author?: string; n?: number }>(`SELECT author, count() AS n FROM memory WHERE active != false GROUP BY author`);
    const byAuthor = by.map((r) => ({ author: String(r.author ?? "") || "not recorded", n: Number(r.n ?? 0) })).sort((a, b) => b.n - a.n).slice(0, 8);
    const disputed = await rows<{ n?: number }>(`SELECT count() AS n FROM memory WHERE verify_status = 'disputed' AND active != false GROUP ALL`);
    const corrections = await rows<{ n?: number }>(`SELECT count() AS n FROM memory WHERE category = 'correction' AND created_at > $since GROUP ALL`, { since: new Date(now - 7 * DAY) });
    return { total: by.reduce((a, r) => a + Number(r.n ?? 0), 0), byAuthor, disputed: Number(disputed[0]?.n ?? 0), corrections7d: Number(corrections[0]?.n ?? 0) };
  });

  const waker = await source(async () => {
    const st = await rows<{ stopped?: boolean; generation?: number }>(`SELECT stopped, generation FROM wake_state:main`);
    return { stopped: st[0]?.stopped === true, generation: Number(st[0]?.generation ?? 0) };
  });

  const machine = await source(async () => ({ reading: (opts.machine ?? readMachine)() }));

  // What needs Charles. Built from the readings above; a source that failed adds its own line.
  const needs: CenterNeed[] = [];
  const failed: Array<[string, Source<unknown>]> = [["approvals", approvals], ["the desk", desk], ["obligations", obligations], ["the waker's switch", waker], ["the machine", machine]];
  for (const [name, s] of failed) if (!s.ok) needs.push({ kind: "machine", text: `${name} could not be read: ${s.error}`, next: "Nothing is known about it right now. This is not the same as nothing pending." });
  if (approvals.ok) {
    if (detail) for (const a of approvals.rows ?? []) needs.push({ kind: "approval", id: a.id, text: a.shown, since: a.asked, next: `Approve or deny (asked by ${a.by})` });
    else if (approvals.pending) needs.push({ kind: "approval", text: `${approvals.pending} approval ${approvals.pending === 1 ? "request" : "requests"} waiting`, next: "Unlock to read and answer" });
  }
  if (desk.ok) {
    const waiting = deskItems.filter((i) => i.status === "needs_charles");
    if (detail) for (const i of waiting) needs.push({ kind: "desk", id: i.id, text: `"${cut(i.title, 160)}" went ${DESK_MAX_ROUNDS} rounds between ${i.author} and ${i.to || "the other agent"} without agreement`, since: iso(i.updated_at), next: "Read both positions and decide" });
    else if (waiting.length) needs.push({ kind: "desk", text: `${waiting.length} desk ${waiting.length === 1 ? "item waits" : "items wait"} for your decision`, next: "Unlock to read" });
  }
  if (obligations.ok) {
    const late = owedAll.map((o) => obligationRow(o, now)).filter((o) => o.overdue);
    if (detail) for (const o of late) needs.push({ kind: "obligation", id: o.id, text: `"${o.title}": ${o.owner} claimed it done and ${o.verifier || "nobody"} has not verified it`, since: o.unverifiedSince, next: `Ask ${o.verifier || "another agent"} to check it, or check it yourself` });
    else if (late.length) needs.push({ kind: "obligation", text: `${late.length} ${late.length === 1 ? "claim has" : "claims have"} stood unverified for more than 3 days`, next: "Unlock to read" });
  }
  // A claim nobody can check is shown at once, not after three days. Eligible NOW means: an
  // agent on this computer, or one that holds a current access key (the gateway says which),
  // and whose privacy rules allow the obligation's class. Past activity does not count: a
  // reviewer whose key was revoked can no longer read its review. When the gateway did not
  // say which keys exist, the only thing known is whether the agent ever touched the desk.
  if (obligations.ok && desk.ok && agents.ok) {
    const ever = new Set(agents.rows.filter((a) => a.lastDeskWrite || a.lastKeyCall).map((a) => a.agent));
    const canNow = (o: Obligation): boolean => {
      const v = o.verifier ?? "";
      if (!v) return false;
      const access = accessFor(v);
      if (!mayRead(access, o.privacy)) return false;
      if (access.all) return true;
      return opts.keyAgents ? opts.keyAgents.includes(v) : ever.has(v);
    };
    const stranded = owedAll.filter((o) => o.status === "claimed_done" && !canNow(o));
    if (detail) for (const o of stranded) needs.push({ kind: "obligation", id: o.id, text: `"${cut(o.title, 160)}": claimed done, and ${o.verifier || "no verifier"} cannot read its review now (no current access key, or its privacy rules exclude it), so nobody can check it`, since: iso(o.updated_at), next: "Name a verifier that is connected, issue it a key, or check it yourself" });
    else if (stranded.length) needs.push({ kind: "obligation", text: `${stranded.length} ${stranded.length === 1 ? "claim has" : "claims have"} no reviewer that can reach the desk now`, next: "Unlock to read" });
  }
  // An outside agent that was sent a wake-up and has made no call since may not have been
  // woken, whatever its service answered (2026-12-13: runs were created there, then queued or failed). The gateway can only see that the event was accepted; this
  // is the other half: nothing came back. Shown after ten minutes, so the owner need not guess.
  if (desk.ok && agents.ok) {
    for (const a of agents.rows) {
      if (!a.lastTold) continue;
      const unread = deskItems.filter((i) => {
        const r = deskRow(i);
        return r.turn === a.agent && i.kind !== "note" && i.status !== "agreed" && i.status !== "needs_charles" && i.status !== "closed" && r.updated && now - Date.parse(r.updated) >= SILENT_AFTER_MS && a.lastTold >= r.updated.slice(0, 16);
      });
      if (!unread.length) continue;
      const oldest = unread.map((i) => deskRow(i).updated).sort()[0]!;
      const mins = Math.floor((now - Date.parse(oldest)) / 60_000);
      // A read is not an answer. 2026-12-13: the agent woke, read the item, wrote nothing, and this said all was well.
      const looked = a.lastKeyCall >= oldest;
      const saw = looked ? "it looked at the desk and wrote nothing" : "no desk activity seen since";
      if (detail) needs.push({ kind: "desk", id: unread[0]!.id, text: `${a.agent} was sent a wake-up for ${unread.length === 1 ? `"${cut(unread[0]!.title, 120)}"` : `${unread.length} desk items`} and has not answered in ${mins} minutes: ${saw}. ${looked ? "It woke, so the wake-up works; its instructions may not cover this item" : "Its service took the wake-up; whether a run began there cannot be seen from here"}`, since: oldest, next: `Nudge ${a.agent} yourself, and look at its run history for queued or failed runs` });
      else needs.push({ kind: "desk", text: `${a.agent} was sent a wake-up ${mins} minutes ago and has not answered: ${saw}`, next: "Nudge it, or unlock to read" });
    }
  }
  if (machine.ok) for (const w of machine.reading.warnings) needs.push({ kind: "machine", text: w, next: "Free space or stop a job before the next large write" });

  // Readings: what local jobs reported. The first thing said about each is whether it is still arriving.
  const readings = await source(async () => {
    const r = readReadings({ dir: opts.readingsDir, now, enroll: true });
    const n = (st: ReadingRow["state"]) => r.rows.filter((x) => x.state === st).length;
    return {
      fresh: n("fresh"), warn: n("warn"), stale: n("stale"), unreadable: n("unreadable"), missing: n("missing"), skipped: r.skipped, ledgerProblem: r.ledgerProblem,
      // Without the owner's session: that a reading exists, what kind, how old, and its state. Its words need the session.
      rows: r.rows.map((x) => (detail ? x : { id: x.id, name: x.name, kind: x.kind, state: x.state, at: x.at, ageS: x.ageS, goodForS: x.goodForS })),
      all: r.rows,
    };
  });
  if (!readings.ok) needs.push({ kind: "reading", text: `readings could not be read: ${readings.error}`, next: "Nothing is known about the server, jobs, deploys or backups right now. This is not the same as all well." });
  else {
    for (const x of readings.all) {
      if (x.state === "stale") needs.push({ kind: "reading", text: `The ${x.name} reading stopped arriving ${span(x.ageS)} ago (it was good for ${span(x.goodForS)})`, since: x.at, next: "Its collector has gone quiet. What it last said is no longer evidence" });
      else if (x.state === "missing") needs.push({ kind: "reading", text: `The ${x.name} reading is missing: its file is gone and it was never retired${x.at ? ` (last heard ${span(x.ageS)} ago)` : ""}`, since: x.at || undefined, next: "Nothing is known about it now. Restore its collector, or retire it on purpose" });
      else if (x.state === "unreadable") needs.push({ kind: "reading", text: `The reading file ${x.file} cannot be used: ${x.problem}`, next: "Fix or remove the file; until then nothing is known from it" });
      else if (x.state === "warn") needs.push({ kind: "reading", text: detail ? `${x.name}: ${x.warnings[0] ?? (x.ok ? x.summary : `not ok. ${x.summary}`)}` : `The ${x.name} reading reports a problem`, since: x.at, next: detail ? (x.warnings.length > 1 ? `and ${x.warnings.length - 1} more on the reading` : "See the reading") : "Unlock to read" });
    }
    if (readings.ledgerProblem) needs.push({ kind: "reading", text: readings.ledgerProblem, next: "A source that disappears may go unnoticed until this is fixed" });
    if (readings.skipped) needs.push({ kind: "reading", text: `${readings.skipped} reading ${readings.skipped === 1 ? "file was" : "files were"} not read: the folder holds more than the page reads`, next: "Remove readings that are no longer written" });
  }
  const have = new Set<ReadingKind>(readings.ok ? readings.all.filter((x) => x.state !== "unreadable").map((x) => x.kind) : []);
  if (readings.ok) delete (readings as { all?: unknown }).all;
  const planned: Array<[ReadingKind, string]> = [
    ["server", "The server: disk, memory and load are read only on the server itself"],
    ["gpu", "Local GPU"],
    ["recording", "Recording jobs (queued, running, stalled, failed)"],
    ["deploy", "Deploy status per site (what is live against what is committed)"],
    ["backup", "Last backup and last verified restore"],
  ];

  return {
    at: new Date(now).toISOString(), detail, approvals, desk, obligations, agents, memory, waker, machine, readings, needs,
    notConnected: planned.filter(([k]) => !have.has(k)).map(([, t]) => t),
  };
}
