/**
 * Sould 1.0 shared desk: the rules that make two models reviewing each other worth something.
 * The store here is a small in-memory stand-in that understands the handful of statements the
 * desk issues; the statements themselves are run against a real database in
 * scripts/desk-probe.sh (a throwaway in-memory database on its own port).
 */

import { describe, it, expect, beforeEach } from "vitest";
import {
  deskPost, deskList, deskRead, deskClaim, deskReply, deskClose, deskLine, deskFull,
  DeskError, DESK_MAX_ROUNDS, type DeskStore,
} from "../src/engine/desk.js";
import { handleDesk } from "../src/tools/desk.js";
import type { GlobalPluginState, SessionState } from "../src/engine/state.js";

class FakeDesk implements DeskStore {
  rows = new Map<string, Record<string, unknown>>();
  n = 0;
  up = true;
  isAvailable() { return this.up; }
  async queryFirst<T>(sql: string, b: Record<string, unknown> = {}): Promise<T[]> {
    if (sql.startsWith("CREATE desk_item")) {
      const id = `desk_item:t${++this.n}`;
      const row = { ...(b.record as Record<string, unknown>), id, created_at: new Date(2026, 11, 12, 10, this.n), updated_at: new Date(2026, 11, 12, 10, this.n) };
      this.rows.set(id, row);
      return [row as T];
    }
    const one = sql.match(/^SELECT \* FROM (desk_item:\w+)$/);
    if (one) { const r = this.rows.get(one[1]!); return r ? [{ ...r } as T] : []; }
    if (sql.startsWith("SELECT * FROM desk_item")) {
      let out = [...this.rows.values()];
      if (sql.includes("status = $status")) out = out.filter((r) => r.status === b.status);
      if (sql.includes("status != 'closed'")) out = out.filter((r) => r.status !== "closed");
      if (sql.includes("owner = $me")) out = out.filter((r) => (r.author !== b.me && (r.to == null || r.to === b.me)) || r.owner === b.me);
      return out.reverse() as T[];
    }
    throw new Error("unexpected query: " + sql);
  }
  async queryExec(sql: string, b: Record<string, unknown> = {}): Promise<void> {
    const m = sql.match(/^UPDATE (desk_item:\w+) SET /);
    if (!m) throw new Error("unexpected exec: " + sql);
    const r = this.rows.get(m[1]!)!;
    if (sql.includes("owner = $me, status = 'claimed'")) {
      if (r.owner == null || r.owner === b.me) { r.owner = b.me; r.status = "claimed"; }
    } else if (sql.includes("replies += $reply")) {
      (r.replies as unknown[]).push(b.reply); r.status = b.status; r.rounds = b.rounds;
    } else if (sql.includes("status = 'closed'")) {
      r.status = "closed"; r.resolution = b.resolution; r.closed_by = b.me;
      if (b.said) r.charles_said = b.said;
    } else throw new Error("unexpected exec: " + sql);
  }
}

const claude = { agent: "claude-code", model: "claude-fable-5-2" };
const codex = { agent: "codex" };
const review = { kind: "review", title: "Count the paths in the snowman map", body: "Count every path in tools/snowman/map.txt and say how many there are." };

let store: FakeDesk;
beforeEach(() => { store = new FakeDesk(); });

describe("posting", () => {
  it("an item carries its author and starts open", async () => {
    const item = await deskPost(store, claude, { ...review, to: "Codex" });
    expect(item).toMatchObject({ author: "claude-code", author_model: "claude-fable-5-2", status: "open", rounds: 0, to: "codex", kind: "review" });
  });
  it("refuses an unsigned writer", async () => {
    await expect(deskPost(store, { agent: "unknown" }, review)).rejects.toThrow(/who is writing/);
    await expect(deskPost(store, { agent: "" }, review)).rejects.toThrow(DeskError);
  });
  it("needs a real kind, title and body", async () => {
    await expect(deskPost(store, claude, { ...review, kind: "rumor" })).rejects.toThrow(/kind/);
    await expect(deskPost(store, claude, { ...review, title: "" })).rejects.toThrow(/title/);
    await expect(deskPost(store, claude, { ...review, body: "" })).rejects.toThrow(/body/);
  });
});

describe("long text is refused, never cut (2026-12-13: a manuscript was cut to 6,000 characters and reported as posted)", () => {
  const long = "word ".repeat(1300).trim();                       // 6,499 characters
  it("a body over the limit is refused with both numbers and nothing is saved", async () => {
    await expect(deskPost(store, claude, { ...review, body: long })).rejects.toThrow(/6499 characters.*at most 6000.*Nothing was saved/);
    expect(store.rows.size).toBe(0);
  });
  it("a body exactly at the limit is kept whole", async () => {
    const exact = "x".repeat(6000);
    const item = await deskPost(store, claude, { ...review, body: exact });
    expect(item.body).toBe(exact);
  });
  it("a long reply, long evidence and a long resolution are refused the same way and the item is unchanged", async () => {
    const item = await deskPost(store, claude, { ...review, to: "codex" });
    await expect(deskReply(store, codex, { id: item.id, verdict: "info", body: long })).rejects.toThrow(/"body" is 6499/);
    await expect(deskReply(store, codex, { id: item.id, verdict: "info", body: "fine", evidence: "e".repeat(2001) })).rejects.toThrow(/"evidence" is 2001/);
    await expect(deskClose(store, claude, { id: item.id, resolution: long })).rejects.toThrow(/"resolution" is 6499/);
    const after = store.rows.get(item.id)!;
    expect(after.replies as unknown[]).toHaveLength(0);
    expect(after.status).toBe("open");
  });
});

describe("independent review", () => {
  it("the asker cannot agree with its own review", async () => {
    const item = await deskPost(store, claude, review);
    await expect(deskReply(store, claude, { id: item.id, verdict: "agree", body: "146, as I said", evidence: "I counted" }))
      .rejects.toThrow(/cannot be agreed by the agent that asked/);
  });
  it("agreement without evidence of a check is refused", async () => {
    const item = await deskPost(store, claude, review);
    await expect(deskReply(store, codex, { id: item.id, verdict: "agree", body: "Looks right." })).rejects.toThrow(/evidence/);
  });
  it("the other agent agreeing with evidence settles it", async () => {
    const item = await deskPost(store, claude, review);
    const after = await deskReply(store, codex, { id: item.id, verdict: "agree", body: "146 paths.", evidence: "walked the map file with my own script: 146 leaf paths" });
    expect(after.status).toBe("agreed");
    expect(after.replies[0]).toMatchObject({ author: "codex", verdict: "agree" });
    expect(after.rounds).toBe(0);
  });
  it("a comment judges nothing and costs no round", async () => {
    const item = await deskPost(store, claude, review);
    const after = await deskReply(store, claude, { id: item.id, body: "The file moved to tools/snowman/map.txt" });
    expect(after).toMatchObject({ status: "open", rounds: 0 });
  });
  it(`stops after ${DESK_MAX_ROUNDS} disputed rounds and waits for Charles`, async () => {
    const item = await deskPost(store, claude, review);
    let after = await deskReply(store, codex, { id: item.id, verdict: "disagree", body: "I count 145." });
    expect(after).toMatchObject({ status: "open", rounds: 1 });
    after = await deskReply(store, claude, { id: item.id, verdict: "disagree", body: "146: you missed the reunion ending." });
    expect(after).toMatchObject({ status: "open", rounds: 2 });
    after = await deskReply(store, codex, { id: item.id, verdict: "changes", body: "Still 145 by my reading of page 31." });
    expect(after).toMatchObject({ status: "needs_charles", rounds: 3 });
    await expect(deskReply(store, claude, { id: item.id, verdict: "disagree", body: "No." })).rejects.toThrow(/waiting for Charles/);
    await expect(deskReply(store, claude, { id: item.id, body: "one more thing" })).rejects.toThrow(/waiting for Charles/);
    expect(deskFull(after)).toContain("show him both positions");
  });
  it("an item waiting for Charles closes only with his own approval, never on quoted words", async () => {
    const item = await deskPost(store, claude, review);
    for (let i = 0; i < DESK_MAX_ROUNDS; i++) await deskReply(store, i % 2 ? claude : codex, { id: item.id, verdict: "disagree", body: `round ${i}` });
    await expect(deskClose(store, claude, { id: item.id, resolution: "I am right, closing." })).rejects.toThrow(/approval_id/);
    // His words typed in by an agent decide nothing (the 0.12 rule let this close it).
    await expect(deskClose(store, claude, { id: item.id, resolution: "146 stands.", charles_said: "its 146, the reunion counts" })).rejects.toThrow(/approval_id/);
    // The tool passes ownerApproved only after spending an approval he granted (test/owner-1-0.test.ts).
    const closed = await deskClose(store, claude, { id: item.id, resolution: "146 stands.", charles_said: "its 146, the reunion counts" }, { ownerApproved: true });
    expect(closed).toMatchObject({ status: "closed", charles_said: "its 146, the reunion counts" });
  });
  it("a review nobody else agreed cannot be closed by its asker alone", async () => {
    const item = await deskPost(store, claude, review);
    await expect(deskClose(store, claude, { id: item.id, resolution: "Fine, done." })).rejects.toThrow(/nobody else has agreed/);
    await deskReply(store, codex, { id: item.id, verdict: "agree", body: "146.", evidence: "counted" });
    expect((await deskClose(store, claude, { id: item.id, resolution: "Both counted 146." })).status).toBe("closed");
  });
});

describe("tasks have one owner", () => {
  const task = { kind: "task", title: "Check the weekly income numbers", body: "Read the affiliate reports for the week and say what earned." };
  it("claiming sets the owner, and a second agent is refused", async () => {
    const item = await deskPost(store, claude, task);
    expect(await deskClaim(store, codex, { id: item.id })).toMatchObject({ owner: "codex", status: "claimed" });
    await expect(deskClaim(store, claude, { id: item.id })).rejects.toThrow(/already owned by codex/);
  });
  it("an item left for one agent cannot be claimed by another", async () => {
    const item = await deskPost(store, claude, { ...task, to: "codex" });
    await expect(deskClaim(store, claude, { id: item.id })).rejects.toThrow(/left for codex/);
  });
  it("only the owner or the author closes it, with a resolution", async () => {
    const item = await deskPost(store, claude, task);
    await deskClaim(store, codex, { id: item.id });
    await expect(deskClose(store, { agent: "gemini" }, { id: item.id, resolution: "closing for them" })).rejects.toThrow(/owned by codex/);
    await expect(deskClose(store, codex, { id: item.id, resolution: "" })).rejects.toThrow(/resolution/);
    expect((await deskClose(store, codex, { id: item.id, resolution: "Two sales, $53.75, both from the event site." })).status).toBe("closed");
    await expect(deskClaim(store, codex, { id: item.id })).rejects.toThrow(/closed/);
  });
});

describe("reading the desk", () => {
  it("mine shows what waits on me, not what I wrote", async () => {
    await deskPost(store, claude, { ...review, to: "codex" });
    await deskPost(store, codex, { kind: "question", title: "Which map file is current?", body: "There are two map files in the repo." });
    expect((await deskList(store, codex, { mine: true })).map((i) => i.title)).toEqual(["Count the paths in the snowman map"]);
    expect((await deskList(store, claude, { mine: true })).map((i) => i.title)).toEqual(["Which map file is current?"]);
    expect(await deskList(store, claude, {})).toHaveLength(2);
  });
  it("closed items leave the default list", async () => {
    const item = await deskPost(store, claude, { kind: "note", title: "Disk is at 48 percent" });
    await deskClose(store, claude, { id: item.id, resolution: "Read and noted." });
    expect(await deskList(store, claude, {})).toHaveLength(0);
    expect(await deskList(store, claude, { status: "all" })).toHaveLength(1);
  });
  it("rejects an id that is not a desk item", async () => {
    await expect(deskRead(store, { id: "memory:abc" })).rejects.toThrow(/desk item id/);
    await expect(deskRead(store, { id: "desk_item:abc; DELETE desk_item" })).rejects.toThrow(DeskError);
    await expect(deskRead(store, { id: "desk_item:nope" })).rejects.toThrow(/no desk item/);
  });
  it("a line says status, kind, author, round and replies", async () => {
    const item = await deskPost(store, claude, { ...review, to: "codex" });
    const after = await deskReply(store, codex, { id: item.id, verdict: "disagree", body: "145." });
    const line = deskLine(after);
    for (const part of ["[open]", "review", "by claude-code/claude-fable-5-2", "for codex", "round 1 of 3", "1 reply"]) expect(line).toContain(part);
  });
});

describe("the desk tool", () => {
  const state = () => ({ store }) as unknown as GlobalPluginState;
  const session = (agent: string) => ({ agent, agentModel: "" }) as unknown as SessionState;
  const out = async (agent: string, args: Record<string, unknown>) => (await handleDesk(state(), session(agent), args)).content[0]!.text;

  it("runs a whole review between two agents", async () => {
    const posted = await out("claude-code", { action: "post", ...review, to: "codex" });
    const id = posted.match(/desk_item:\w+/)![0];
    expect(await out("codex", { action: "list", mine: true })).toContain(id);
    expect(await out("codex", { action: "read", id })).toContain("Count every path");
    expect(await out("codex", { action: "reply", id, verdict: "agree", body: "146.", evidence: "my own count" })).toContain("[agreed]");
    expect(await out("claude-code", { action: "close", id, resolution: "Both counted 146." })).toContain("[closed]");
    expect(await out("claude-code", { action: "list" })).toContain("empty");
  });
  it("a broken rule comes back as a plain message, not a crash", async () => {
    const id = (await out("claude-code", { action: "post", ...review })).match(/desk_item:\w+/)![0];
    expect(await out("claude-code", { action: "reply", id, verdict: "agree", body: "yes", evidence: "x" })).toMatch(/^Desk: a review cannot be agreed/);
    expect(await out("claude-code", { action: "dance" })).toContain("Unknown desk action");
    expect(await out("", { action: "post", ...review })).toMatch(/^Desk: the desk needs to know who is writing/);
  });
  it("says so when the database is down", async () => {
    store.up = false;
    expect(await out("codex", { action: "list" })).toContain("not reachable");
  });
});
