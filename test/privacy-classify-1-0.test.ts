/**
 * Sould 1.0: sorting older memories into privacy classes. The rules must lean private, the
 * dry run must change nothing, and writing needs Charles's own words.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { suggestClass, addToProposal, emptyProposal } from "../src/engine/privacy-classify.js";
import { handlePrivacy } from "../src/tools/privacy.js";
import { _resetAccessCache } from "../src/engine/access.js";
import type { GlobalPluginState, SessionState } from "../src/engine/state.js";
import { actionContent, digestOf } from "../src/engine/owner.js";

describe("the word rules lean private", () => {
  it("a work note that mentions the case is legal, not business", () => {
    expect(suggestClass("Cash is tight this month: the lawyer bill and the trial continuation, so bias work toward client collections.").cls).toBe("legal");
  });
  it("family beats money and work", () => {
    expect(suggestClass("He is building the picks network for his son's future and to clear the debt.").cls).toBe("family");
  });
  it("personal money is financial", () => {
    expect(suggestClass("Income does not yet cover living costs, so the debt grows.").cls).toBe("financial");
  });
  it("health and private life are personal", () => {
    expect(suggestClass("He mentioned a doctor's appointment on Tuesday.").cls).toBe("personal");
  });
  it("plain work is business", () => {
    expect(suggestClass("picksbyevent deploy: the publisher copies the build every 15 minutes.").cls).toBe("business");
    expect(suggestClass("The client wants the WordPress page moved before Friday.").cls).toBe("business");
  });
  it("anything that mentions credentials is never given a class, whatever else it is about", () => {
    for (const t of [
      "canweb2 server access: FTP creds, Cloudflare zones, GitHub backup",
      "The API key for the picks deploy lives in the VPS .env file",
      "VPS SSH: the key is kalshi-bots-key.pem",
      "Client WordPress login details are in the vault; password rotated in June",
    ]) expect(suggestClass(t).cls, t).toBe("");
  });
  it("catches more private words", () => {
    expect(suggestClass("He is doing this for his son.").cls).toBe("family");
    expect(["family", "legal"]).toContain(suggestClass("The site work paused after the divorce filing.").cls);
    expect(suggestClass("A police report was filed about the stolen sign.").cls).toBe("legal");
    expect(suggestClass("Hospital visit moved the client call.").cls).toBe("personal");
  });
  it("what matches nothing stays unclassified", () => {
    expect(suggestClass("He likes plain sentences with concrete detail.").cls).toBe("");
    expect(suggestClass("").cls).toBe("");
  });
  it("folds rows into counts, ids and a few samples", () => {
    const p = addToProposal(emptyProposal(), [
      { id: "memory:a", text: "deploy the site" }, { id: "memory:b", text: "the custody hearing" },
      { id: "memory:c", text: "likes plain words" }, { id: "memory:d", text: "nginx server config" },
    ], 1);
    expect(p.scanned).toBe(4);
    expect(p.counts).toEqual({ business: 2, legal: 1, unclassified: 1 });
    expect(p.ids.business).toEqual(["memory:a", "memory:d"]);
    expect(p.samples.business).toEqual(["deploy the site"]);
  });
});

describe("the privacy tool", () => {
  const rows = [
    { id: "memory:w1", text: "picksbytown build finished" },
    { id: "memory:w2", text: "client invoice sent" },
    { id: "memory:l1", text: "the custody order from the court" },
    { id: "memory:u1", text: "he likes plain words" },
    { id: "memory:bad id", text: "deploy script" },
  ];
  function make() {
    const queryFirst = vi.fn(async (sql: string) => sql.includes("GROUP BY privacy")
      ? [{ privacy: "business", n: 3 }, { n: 9000 }]
      : rows);
    const queryExec = vi.fn(async () => undefined);
    const state = { store: { isAvailable: () => true, queryFirst, queryExec } } as unknown as GlobalPluginState;
    return { state, queryFirst, queryExec };
  }
  const session = (agent: string) => ({ sessionId: "s", agent }) as unknown as SessionState;
  const text = async (p: Promise<{ content: Array<{ text: string }> }>) => (await p).content[0]!.text;
  beforeEach(() => { _resetAccessCache(); process.env.SOULD_ACCESS_FILE = "/nonexistent/access.json"; });
  afterEach(() => { delete process.env.SOULD_ACCESS_FILE; _resetAccessCache(); });

  it("report counts each class and the unclassified rest", async () => {
    const { state } = make();
    const out = await text(handlePrivacy(state, session("claude-code"), { action: "report" }));
    expect(out).toContain("business: 3");
    expect(out).toContain("unclassified: 9000");
    expect(out).toContain("legal: 0");
  });
  it("propose is a dry run: counts and samples, no writes", async () => {
    const { state, queryExec } = make();
    const out = await text(handlePrivacy(state, session("claude-code"), { action: "propose" }));
    expect(out).toContain("5 unclassified memories read, nothing changed");
    expect(out).toContain("business: 3");
    expect(out).toContain("legal: 1");
    expect(out).toContain("unclassified: 1");
    expect(queryExec).not.toHaveBeenCalled();
  });
  it("apply refuses without Charles's approval, even with his words quoted, and without classes", async () => {
    const { state, queryExec } = make();
    expect(await text(handlePrivacy(state, session("claude-code"), { action: "apply", classes: ["business"] }))).toContain("needs approval_id");
    expect(await text(handlePrivacy(state, session("claude-code"), { action: "apply", classes: ["business"], charles_said: "yes share the business ones" }))).toContain("needs approval_id");
    expect(await text(handlePrivacy(state, session("claude-code"), { action: "apply", charles_said: "yes share the business ones" }))).toContain('needs "classes"');
    expect(queryExec).not.toHaveBeenCalled();
  });
  it("apply writes only the classes named, only where no class is set, and skips a malformed id", async () => {
    const { state, queryExec, queryFirst } = make();
    // An approval Charles granted for exactly these classes (how it gets granted: test/owner-1-0.test.ts).
    const approval = { id: "owner_approval:a1", kind: "privacy_apply", status: "granted", expires_at: Date.now() + 60_000, shown: "",
      digest: digestOf("privacy_apply", actionContent("privacy_apply", { classes: ["business"] })) };
    const plain = queryFirst.getMockImplementation()!;
    queryFirst.mockImplementation(async (sql: string) => (sql.includes("owner_approval") ? [approval] : plain(sql)) as never);
    const out = await text(handlePrivacy(state, session("claude-code"), { action: "apply", classes: ["business"], charles_said: "yes share the business ones", approval_id: "owner_approval:a1" }));
    expect(out).toContain("business: 2");
    expect(queryExec).toHaveBeenCalledTimes(1);
    const [sql, bind] = queryExec.mock.calls[0]! as unknown as [string, Record<string, string>];
    expect(sql).toMatch(/^UPDATE memory:w1, memory:w2 SET privacy = \$cls/);
    expect(sql).toContain("WHERE privacy IS NONE");
    expect(sql).not.toContain("memory:l1");
    expect(bind.cls).toBe("business");
    expect(bind.basis).toContain("owner_approval:a1");
  });
  it("set classes one memory and checks its inputs", async () => {
    const { state, queryExec } = make();
    expect(await text(handlePrivacy(state, session("codex"), { action: "set", id: "memory:w1", privacy: "legal" }))).toBe("memory:w1 is now classed legal.");
    expect(await text(handlePrivacy(state, session("codex"), { action: "set", id: "memory:w1; DROP", privacy: "legal" }))).toContain('needs "id"');
    expect(await text(handlePrivacy(state, session("codex"), { action: "set", id: "memory:w1", privacy: "public" }))).toContain('needs "privacy"');
    expect(queryExec).toHaveBeenCalledTimes(1);
  });
  it("an agent from outside cannot use it", async () => {
    const { state, queryFirst, queryExec } = make();
    expect(await text(handlePrivacy(state, session("astra"), { action: "apply", classes: ["legal"], charles_said: "sure" }))).toContain("owner's machine only");
    expect(queryFirst).not.toHaveBeenCalled();
    expect(queryExec).not.toHaveBeenCalled();
  });
});
