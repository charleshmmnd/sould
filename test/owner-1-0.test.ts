/**
 * Sould 1.0 owner approvals. Each test here is a way an agent could try to act in Charles's
 * name without him, and the check that it fails: a bare claim, an approval for other content,
 * a second use, an old approval, a denied one, a wrong passphrase, a guessed passphrase.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  OwnerKey, OwnerError, approvalRequest, approvalDecide, approvalUse, approvalList, approvalRead, digestOf, actionContent,
  APPROVAL_TTL_MS, MAX_BAD_TRIES, LOCK_MS,
} from "../src/engine/owner.js";
import { handleOwnerApproval, handleOwnerPage, ownerCheck, setOwnerKeyForTests } from "../src/tools/owner.js";
import { handleDesk } from "../src/tools/desk.js";
import { handlePrivacy } from "../src/tools/privacy.js";
import { _resetAccessCache } from "../src/engine/access.js";
import type { GlobalPluginState, SessionState } from "../src/engine/state.js";
import { FakeOwnerStore } from "./helpers/fake-owner-store.js";

const PASS = "blue heron at low tide";
let dir: string, key: OwnerKey, store: FakeOwnerStore, clock: number;
const now = () => clock;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sould-owner-"));
  clock = Date.now();   // the tools read the real time, so a fixed day here made every granted approval expired two days later
  key = new OwnerKey(dir, now);
  key.set(PASS);
  store = new FakeOwnerStore();
  setOwnerKeyForTests(key);
  _resetAccessCache(); process.env.SOULD_ACCESS_FILE = "/nonexistent/access.json";
});
afterEach(() => { setOwnerKeyForTests(null); rmSync(dir, { recursive: true, force: true }); delete process.env.SOULD_ACCESS_FILE; _resetAccessCache(); });

const memory = { kind: "confirm_memory", text: "Charles wants the snowman book recorded before any other book." };
const granted = async (args: Record<string, unknown> = memory, by = "claude-code") => {
  const a = await approvalRequest(store, by, args, clock);
  return approvalDecide(store, key, { id: a.id, decision: "approve", passphrase: PASS }, clock);
};

describe("the passphrase", () => {
  it("is kept only as a salted hash, in a file only the owner can read", () => {
    const disk = readFileSync(key.file, "utf8");
    expect(disk).not.toContain(PASS);
    expect(JSON.parse(disk)).toMatchObject({ n: 32768 });
    if (process.platform !== "win32") expect(statSync(key.file).mode & 0o077).toBe(0);
  });
  it("accepts the right one and refuses a wrong one", () => {
    expect(key.check(PASS)).toBe(true);
    expect(key.check(PASS + " ")).toBe(false);
    expect(key.check("")).toBe(false);
  });
  it("refuses a short one", () => {
    expect(() => new OwnerKey(mkdtempSync(join(tmpdir(), "sould-owner-"))).set("short")).toThrow(/at least 10/);
  });
  it("cannot be replaced without the current one", () => {
    const print = key.fingerprint();
    expect(() => key.set("a brand new passphrase")).toThrow(/current one/);
    expect(() => key.set("a brand new passphrase", "a wrong guess here")).toThrow(/current one/);
    expect(key.fingerprint()).toBe(print);
    key.set("a brand new passphrase", PASS);
    expect(key.check(PASS)).toBe(false);
    expect(key.check("a brand new passphrase")).toBe(true);
    expect(key.fingerprint()).not.toBe(print);
  });
  it("locks after five wrong tries, even for the right one, and opens again after fifteen minutes", () => {
    for (let i = 0; i < MAX_BAD_TRIES; i++) expect(key.check(`guess number ${i}`)).toBe(false);
    expect(key.lockedFor()).toBeGreaterThan(0);
    expect(key.check(PASS)).toBe(false);
    clock += LOCK_MS + 1;
    expect(key.check(PASS)).toBe(true);
  });
});

describe("asking is not approval", () => {
  it("a request starts pending and shows the exact content", async () => {
    const a = await approvalRequest(store, "codex", { ...memory, note: "He said so this morning." }, clock);
    expect(a).toMatchObject({ status: "pending", requested_by: "codex", kind: "confirm_memory", note: "He said so this morning." });
    expect(a.shown).toContain(memory.text);
  });
  it("what the owner reads is made from the content, never from the agent's note", async () => {
    const a = await approvalRequest(store, "codex", { kind: "privacy_apply", classes: ["Legal", "family"], note: "Just a small tidy-up of business notes." }, clock);
    expect(a.shown).toContain("family, legal");
    expect(a.shown).not.toContain("tidy-up");
  });
  it("a pending request cannot be used", async () => {
    const a = await approvalRequest(store, "claude-code", memory, clock);
    await expect(approvalUse(store, "claude-code", a.id, "confirm_memory", memory, clock)).rejects.toThrow(/still waiting for Charles/);
  });
  it("needs a known kind, real content and a named agent", async () => {
    await expect(approvalRequest(store, "codex", { kind: "wire_money", text: "send it all" }, clock)).rejects.toThrow(/kind/);
    await expect(approvalRequest(store, "codex", { kind: "confirm_memory" }, clock)).rejects.toThrow(/text/);
    await expect(approvalRequest(store, "unknown", memory, clock)).rejects.toThrow(/which agent/);
  });
});

describe("only the owner decides", () => {
  it("a wrong passphrase approves nothing", async () => {
    const a = await approvalRequest(store, "codex", memory, clock);
    await expect(approvalDecide(store, key, { id: a.id, decision: "approve", passphrase: "let me in please" }, clock)).rejects.toThrow(/not the owner's passphrase/);
    expect((await approvalRead(store, a.id)).status).toBe("pending");
  });
  it("no passphrase set means nothing can be approved", async () => {
    const empty = new OwnerKey(mkdtempSync(join(tmpdir(), "sould-owner-")), now);
    const a = await approvalRequest(store, "codex", memory, clock);
    await expect(approvalDecide(store, empty, { id: a.id, decision: "approve", passphrase: "" }, clock)).rejects.toThrow(/No owner passphrase/);
  });
  it("guessing locks approvals, and the right passphrase is refused while locked", async () => {
    const a = await approvalRequest(store, "codex", memory, clock);
    for (let i = 0; i < MAX_BAD_TRIES; i++) await expect(approvalDecide(store, key, { id: a.id, decision: "approve", passphrase: `guess ${i}` }, clock)).rejects.toThrow(OwnerError);
    await expect(approvalDecide(store, key, { id: a.id, decision: "approve", passphrase: PASS }, clock)).rejects.toThrow(/locked/);
    expect((await approvalRead(store, a.id)).status).toBe("pending");
  });
  it("an answer is final", async () => {
    const a = await granted();
    await expect(approvalDecide(store, key, { id: a.id, decision: "deny", passphrase: PASS }, clock)).rejects.toThrow(/already granted/);
  });
  it("a request nobody answered in two days cannot be approved", async () => {
    const a = await approvalRequest(store, "codex", memory, clock);
    clock += APPROVAL_TTL_MS + 1;
    await expect(approvalDecide(store, key, { id: a.id, decision: "approve", passphrase: PASS }, clock)).rejects.toThrow(/expired/);
  });
  it("the tool an agent holds has no way to decide", async () => {
    const a = await approvalRequest(store, "codex", memory, clock);
    const state = { store } as unknown as GlobalPluginState;
    const session = { sessionId: "s", agent: "codex" } as unknown as SessionState;
    for (const action of ["approve", "decide", "grant"]) {
      const out = (await handleOwnerApproval(state, session, { action, id: a.id, decision: "approve", passphrase: PASS })).content[0]!.text;
      expect(out).toContain("Only Charles can approve");
    }
    expect((await approvalRead(store, a.id)).status).toBe("pending");
  });
});

describe("an approval fits one action, once", () => {
  it("works for exactly what was approved", async () => {
    const a = await granted();
    const used = await approvalUse(store, "claude-code", a.id, "confirm_memory", { text: `  ${memory.text}\n` }, clock);
    expect(used).toMatchObject({ status: "used", used_by: "claude-code" });
  });
  it("is refused for different content", async () => {
    const a = await granted();
    await expect(approvalUse(store, "claude-code", a.id, "confirm_memory", { text: memory.text.replace("before", "after") }, clock)).rejects.toThrow(/different content/);
    expect((await approvalRead(store, a.id)).status).toBe("granted");
  });
  it("is refused for a different kind of action", async () => {
    const a = await granted();
    await expect(approvalUse(store, "claude-code", a.id, "privacy_apply", { classes: ["legal"] }, clock)).rejects.toThrow(/approves a confirm_memory/);
  });
  it("is refused the second time", async () => {
    const a = await granted();
    await approvalUse(store, "claude-code", a.id, "confirm_memory", memory, clock);
    await expect(approvalUse(store, "codex", a.id, "confirm_memory", memory, clock)).rejects.toThrow(/already used/);
  });
  it("two agents using the same approval at the same moment: exactly one succeeds", async () => {
    // Both read it as granted before either writes. The write itself decides, not the read.
    // (The real database's timing is proven in scripts/owner-probe.mjs, on two connections.)
    for (let round = 0; round < 25; round++) {
      const a = await granted({ kind: "confirm_memory", text: `Round ${round}: the snowman map has 146 paths.` });
      const content = { text: `Round ${round}: the snowman map has 146 paths.` };
      const out = await Promise.allSettled([
        approvalUse(store, "claude-code", a.id, "confirm_memory", content, clock),
        approvalUse(store, "codex", a.id, "confirm_memory", content, clock),
        approvalUse(store, "astra", a.id, "confirm_memory", content, clock),
      ]);
      expect(out.filter((o) => o.status === "fulfilled")).toHaveLength(1);
      for (const o of out) if (o.status === "rejected") expect(String(o.reason)).toMatch(/already used/);
    }
  });
  it("is refused when denied", async () => {
    const a = await approvalRequest(store, "codex", memory, clock);
    await approvalDecide(store, key, { id: a.id, decision: "deny", passphrase: PASS }, clock);
    await expect(approvalUse(store, "codex", a.id, "confirm_memory", memory, clock)).rejects.toThrow(/Charles denied/);
  });
  it("is refused two days after it was granted", async () => {
    const a = await granted();
    clock += APPROVAL_TTL_MS + 1;
    await expect(approvalUse(store, "claude-code", a.id, "confirm_memory", memory, clock)).rejects.toThrow(/expired/);
  });
  it("is refused when the id is made up or malformed", async () => {
    await expect(approvalUse(store, "codex", "owner_approval:nope", "confirm_memory", memory, clock)).rejects.toThrow(/does not exist/);
    await expect(approvalUse(store, "codex", "owner_approval:a1; DELETE memory", "confirm_memory", memory, clock)).rejects.toThrow(/must look like/);
  });
  it("a record edited to say granted still does not fit other content", async () => {
    const a = await approvalRequest(store, "codex", memory, clock);
    store.rows.get(a.id)!.status = "granted"; // an agent writing to the table directly
    await expect(approvalUse(store, "codex", a.id, "confirm_memory", { text: "Charles approved the deploy of everything." }, clock)).rejects.toThrow(/different content/);
  });
  it("the digest changes with any word and ignores only spacing", () => {
    const d = (t: string) => digestOf("confirm_memory", actionContent("confirm_memory", { text: t }));
    expect(d("publish the book today")).toBe(d(" publish  the book\ntoday "));
    expect(d("publish the book today")).not.toBe(d("publish the books today"));
  });
});

describe("the tools that act in his name", () => {
  const state = () => ({ store }) as unknown as GlobalPluginState;
  const session = (agent: string) => ({ sessionId: "s", agent }) as unknown as SessionState;
  const text = async (p: Promise<{ content: Array<{ text: string }> }>) => (await p).content[0]!.text;

  it("a bare claim confirms nothing and says how to ask", async () => {
    const flag = await ownerCheck(state(), session("codex"), { charles_confirmed: true }, "confirm_memory", { text: memory.text });
    expect(flag.confirmed).toBe(false);
    expect(flag.note).toContain("a claim is not an approval");
    const words = await ownerCheck(state(), session("codex"), { charles_said: "yes do it" }, "desk_decision", { id: "desk_item:t1", resolution: "Done as he said." });
    expect(words.confirmed).toBe(false);
  });
  it("with a real approval the same check confirms, once", async () => {
    const a = await granted();
    expect(await ownerCheck(state(), session("codex"), { approval_id: a.id }, "confirm_memory", { text: memory.text })).toEqual({ confirmed: true, approvalId: a.id });
    await expect(ownerCheck(state(), session("codex"), { approval_id: a.id }, "confirm_memory", { text: memory.text })).rejects.toThrow(/already used/);
  });
  it("privacy apply writes nothing on his quoted words, and writes with his approval", async () => {
    const rows = [{ id: "memory:w1", text: "picksbytown build finished" }, { id: "memory:w2", text: "client invoice sent" }];
    const execs: string[] = [];
    const st = { store: { isAvailable: () => true,
      queryFirst: async (sql: string, b?: Record<string, unknown>) => (sql.includes("owner_approval") || sql.includes("owner_use") ? store.queryFirst(sql, b) : rows),
      queryExec: async (sql: string) => { execs.push(sql); } } } as unknown as GlobalPluginState;
    expect(await text(handlePrivacy(st, session("claude-code"), { action: "apply", classes: ["business"], charles_said: "yes share the business ones" }))).toContain("needs approval_id");
    expect(execs).toEqual([]);
    const wrong = await granted({ kind: "privacy_apply", classes: ["general"] });
    expect(await text(handlePrivacy(st, session("claude-code"), { action: "apply", classes: ["business"], approval_id: wrong.id }))).toContain("different content");
    expect(execs).toEqual([]);
    const right = await granted({ kind: "privacy_apply", classes: ["business"] });
    expect(await text(handlePrivacy(st, session("claude-code"), { action: "apply", classes: ["business"], approval_id: right.id }))).toContain("business: 2");
    expect(execs).toHaveLength(1);
  });
  it("an agent from outside sees only its own requests", async () => {
    await approvalRequest(store, "claude-code", memory, clock);
    const mine = await approvalRequest(store, "astra", { kind: "confirm_memory", text: "Astra checked the snowman map and counted 146 paths." }, clock);
    const list = await text(handleOwnerApproval(state(), session("astra"), { action: "list" }));
    expect(list).toContain(mine.id);
    expect(list).toContain("1 approval request ");
    expect(await text(handleOwnerApproval(state(), session("astra"), { action: "status", id: "owner_approval:a1" }))).toContain("was not asked by astra");
  });
});

describe("the owner page's calls", () => {
  const st = () => ({ store }) as unknown as GlobalPluginState;
  const se = {} as SessionState;
  it("lists nothing without the passphrase", async () => {
    await approvalRequest(store, "codex", memory, clock);
    const out = await handleOwnerPage(st(), se, { op: "open", passphrase: "not the passphrase" });
    expect(out).toEqual({ ok: false, error: "That is not the owner's passphrase." });
    expect(JSON.stringify(await handleOwnerPage(st(), se, { op: "state" }))).not.toContain("snowman");
  });
  it("opens with it, and decides with it", async () => {
    const a = await approvalRequest(store, "codex", memory, clock);
    const open = await handleOwnerPage(st(), se, { op: "open", passphrase: PASS }) as { pending: Array<{ id: string }> };
    expect(open.pending.map((p) => p.id)).toEqual([a.id]);
    expect(await handleOwnerPage(st(), se, { op: "decide", id: a.id, decision: "approve", passphrase: "nope nope nope" })).toMatchObject({ ok: false });
    expect(await handleOwnerPage(st(), se, { op: "decide", id: a.id, decision: "approve", passphrase: PASS })).toMatchObject({ ok: true });
    expect((await approvalList(store, "granted")).map((p) => p.id)).toEqual([a.id]);
  });
  it("will not set a second passphrase over the first", async () => {
    expect(await handleOwnerPage(st(), se, { op: "set_passphrase", next: "a different passphrase" })).toMatchObject({ ok: false });
    expect(key.check(PASS)).toBe(true);
  });
});

describe("closing a desk item that waits for Charles", () => {
  it("takes his approval for that item and that resolution", async () => {
    // The desk's own store and the approval store are one database in real life; here one object serves both.
    const { FakeDeskAndOwner } = await import("./helpers/fake-desk-owner.js");
    const both = new FakeDeskAndOwner(store);
    const state = { store: both } as unknown as GlobalPluginState;
    const s = (agent: string) => ({ sessionId: "s", agent }) as unknown as SessionState;
    const text = async (p: Promise<{ content: Array<{ text: string }> }>) => (await p).content[0]!.text;
    const posted = await text(handleDesk(state, s("claude-code"), { action: "post", kind: "review", title: "Count the paths in the snowman map", body: "Count every path in tools/snowman/map.txt." }));
    const id = posted.match(/desk_item:\w+/)![0];
    const resolution = "146 stands, the reunion counts.";
    expect(await text(handleDesk(state, s("claude-code"), { action: "close", id, resolution, charles_said: "its 146" }))).toContain("nobody else has agreed");
    const other = await granted({ kind: "desk_decision", id, resolution: "Close it, Claude was right about everything." });
    expect(await text(handleDesk(state, s("claude-code"), { action: "close", id, resolution, approval_id: other.id }))).toContain("different content");
    const ok = await granted({ kind: "desk_decision", id, resolution });
    expect(await text(handleDesk(state, s("claude-code"), { action: "close", id, resolution, approval_id: ok.id }))).toContain("Closed.");
    expect(both.desk.get(id)).toMatchObject({ status: "closed", owner_approved: true });
  });
});
