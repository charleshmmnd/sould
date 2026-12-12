/**
 * Sould 1.0 shared memory: several models on one memory, none of them able to overwrite
 * another, and the owner deciding who reads what.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accessFor, mayRead, cleanPrivacy, _resetAccessCache, RESTRICTED_AGENT_TOOLS } from "../src/engine/access.js";
import { commitKnowledge } from "../src/engine/commit.js";
import { SurrealStore } from "../src/engine/surreal.js";
import { handleRecordFinding, readContribution } from "../src/tools/record-finding.js";
import { handleImportMemories, IMPORT_MAX_ITEMS } from "../src/tools/import-memories.js";
import { handleSupersede } from "../src/tools/supersede.js";
import { handleDesk } from "../src/tools/desk.js";
import type { GlobalPluginState, SessionState } from "../src/engine/state.js";

describe("who may read what", () => {
  it("the two local agents read everything, as before", () => {
    for (const a of ["claude-code", "codex", ""]) {
      const access = accessFor(a, {});
      expect(access.all).toBe(true);
      expect(mayRead(access, "legal")).toBe(true);
      expect(mayRead(access, undefined)).toBe(true);
    }
  });
  it("an agent from outside reads general and business only, and nothing unclassified", () => {
    const access = accessFor("astra", {});
    expect(access.all).toBe(false);
    expect(mayRead(access, "general")).toBe(true);
    expect(mayRead(access, "business")).toBe(true);
    for (const c of ["personal", "family", "legal", "financial", "", undefined, "nonsense"]) expect(mayRead(access, c)).toBe(false);
  });
  it("the owner's policy file decides", () => {
    const policy = { agents: { astra: { classes: ["general", "business", "personal"], unclassified: false }, codex: { classes: ["business"] }, helper: { classes: ["*"] } } };
    expect(mayRead(accessFor("astra", policy), "personal")).toBe(true);
    expect(mayRead(accessFor("astra", policy), "family")).toBe(false);
    expect(mayRead(accessFor("codex", policy), "legal")).toBe(false); // the owner can narrow a local agent too
    expect(accessFor("helper", policy).all).toBe(true);
  });
  it("reads the policy from the file, and a broken file means the defaults", () => {
    const dir = mkdtempSync(join(tmpdir(), "sould-access-"));
    const file = join(dir, "access.json");
    const old = process.env.SOULD_ACCESS_FILE;
    process.env.SOULD_ACCESS_FILE = file;
    try {
      writeFileSync(file, JSON.stringify({ agents: { astra: { classes: ["family"] } } }));
      _resetAccessCache();
      expect(mayRead(accessFor("astra"), "family")).toBe(true);
      writeFileSync(file, "{ not json");
      _resetAccessCache();
      expect(mayRead(accessFor("astra"), "family")).toBe(false);
    } finally {
      if (old === undefined) delete process.env.SOULD_ACCESS_FILE; else process.env.SOULD_ACCESS_FILE = old;
      _resetAccessCache();
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("a restricted agent gets the shared-memory tools and no others", () => {
    expect([...RESTRICTED_AGENT_TOOLS].sort()).toEqual(["desk", "import_memories", "owner_approval", "recall", "record_finding", "supersede"]);
  });
  it("only known privacy classes are accepted", () => {
    expect(cleanPrivacy(" Legal ")).toBe("legal");
    expect(cleanPrivacy("secret")).toBe("");
    expect(cleanPrivacy(7)).toBe("");
  });
});

describe("contribution fields", () => {
  it("reads source, original date, confidence and privacy, and never takes a confirmation on the caller's word", () => {
    expect(readContribution({ source: " chatgpt-memory ", original_date: "2025-03-14", confidence: 1.7, charles_confirmed: true, privacy: "family" }))
      .toEqual({ source: "chatgpt-memory", originalDate: "2025-03-14", confidence: 1, privacy: "family" });
  });
  it("drops what is not usable", () => {
    expect(readContribution({ original_date: "last spring", confidence: "high", charles_confirmed: "yes", privacy: "top-secret" })).toEqual({});
  });
});

function bareStore() {
  const s = Object.create(SurrealStore.prototype) as SurrealStore & { queryExec: ReturnType<typeof vi.fn>; relate: ReturnType<typeof vi.fn> };
  s.queryExec = vi.fn(async () => undefined);
  s.relate = vi.fn(async () => true);
  return s;
}

describe("the store keeps where a record came from", () => {
  it("stamps source, original date, import time, confidence and confirmation with the author", async () => {
    const s = bareStore();
    await s.stampProvenance("memory:abc", { author: "astra", imported: true, source: "chatgpt-memory", originalDate: "2025-03-14", confidence: 0.8, charlesConfirmed: true, privacy: "business" });
    const calls = s.queryExec.mock.calls;
    expect(calls[0]![0]).toContain("SET privacy = $privacy WHERE privacy IS NONE");
    const [sql, bind] = calls[1]!;
    for (const part of ["origin_source = $source", "original_date = $odate", "imported_at = time::now()", "contributor_confidence = $conf", "charles_confirmed = true", "WHERE author IS NONE"]) expect(sql).toContain(part);
    expect(bind).toMatchObject({ author: "astra", status: "assumed", source: "chatgpt-memory", odate: "2025-03-14", conf: 0.8 });
  });
  it("a privacy class can be added to a record with no author change", async () => {
    const s = bareStore();
    await s.stampProvenance("memory:abc", { privacy: "legal" });
    expect(s.queryExec).toHaveBeenCalledTimes(1);
    expect(s.queryExec.mock.calls[0]![1]).toEqual({ privacy: "legal" });
  });
  it("reads provenance for many rows in one query, and a failed read throws", async () => {
    const s = bareStore() as ReturnType<typeof bareStore> & { queryFirst: ReturnType<typeof vi.fn> };
    s.queryFirst = vi.fn(async () => [{ id: "memory:a1", author: "astra", privacy: "business" }, { id: "memory:b2" }]);
    const got = await s.getProvenance(["memory:a1", "memory:b2", "memory:a1", "turn:zz", "memory:bad id; DROP"]);
    expect(s.queryFirst).toHaveBeenCalledTimes(1);
    expect(s.queryFirst.mock.calls[0]![0]).toMatch(/FROM memory:a1, memory:b2$/);
    expect([...got.keys()]).toEqual(["memory:a1"]);
    s.queryFirst = vi.fn(async () => { throw new Error("db down"); });
    await expect(s.getProvenance(["memory:a1"])).rejects.toThrow("db down");
  });
  it("a dispute marks both records and ties them, retiring neither", async () => {
    const s = bareStore();
    await s.markDisputed("memory:new1", "memory:old1");
    const sqls = s.queryExec.mock.calls.map((c) => c[0] as string);
    expect(sqls[0]).toContain("UPDATE memory:new1 SET verify_status = 'disputed'");
    expect(sqls[1]).toContain("UPDATE memory:old1 SET verify_status = 'disputed'");
    expect(sqls.join(" ")).not.toMatch(/status = 'superseded'|stability/);
    expect(s.relate).toHaveBeenCalledWith("memory:new1", "contradicts", "memory:old1");
  });
});

function mockState(targetAuthor: string | undefined) {
  const store = {
    isAvailable: () => true,
    createMemory: vi.fn(async () => "memory:corr1"),
    relate: vi.fn(async () => true),
    queryFirst: vi.fn(async () => [] as unknown[]),
    queryExec: vi.fn(async () => undefined),
    stampProvenance: vi.fn(async () => undefined),
    markDisputed: vi.fn(async () => undefined),
    getProvenance: vi.fn(async (ids: string[]) => new Map(ids.filter(() => targetAuthor !== undefined).map((i) => [i, { author: targetAuthor }]))),
    updateConceptStability: vi.fn(async () => undefined),
  };
  const embeddings = { isAvailable: () => true, embed: vi.fn(async () => new Array(1024).fill(0.1)) };
  return { store, embeddings } as unknown as GlobalPluginState & { store: typeof store };
}

const correction = (provenance: Record<string, unknown> | undefined) => ({
  kind: "correction" as const, text: "CORRECTION: the map has 146 paths", oldId: "memory:old1", importance: 9,
  sessionId: "s1", linkConcepts: false, provenance,
});

describe("one model does not overwrite another's record", () => {
  it("a correction of another agent's memory becomes a dispute: both kept, nothing superseded", async () => {
    const state = mockState("claude-code");
    const r = await commitKnowledge(state, correction({ author: "astra" }));
    expect(state.store.markDisputed).toHaveBeenCalledWith("memory:corr1", "memory:old1");
    expect(r.disputedIds).toEqual(["memory:old1"]);
    expect(r.supersededIds).toEqual([]);
    expect(state.store.relate).not.toHaveBeenCalledWith("memory:corr1", "supersedes", "memory:old1");
    expect(r.skippedByGuard?.[0]?.reason).toContain("written by claude-code, corrected by astra");
  });
  it("a record from before authorship belongs to Claude Code: another agent disputes it, Claude Code may replace it", async () => {
    const other = mockState(undefined);
    expect((await commitKnowledge(other, correction({ author: "codex" }))).disputedIds).toEqual(["memory:old1"]);
    const own = mockState(undefined);
    const r = await commitKnowledge(own, correction({ author: "claude-code" }));
    expect(r.disputedIds).toEqual([]);
    expect(r.supersededIds).toEqual(["memory:old1"]);
  });
  it("an agent may correct its own record", async () => {
    const state = mockState("astra");
    const r = await commitKnowledge(state, correction({ author: "astra" }));
    expect(r.supersededIds).toEqual(["memory:old1"]);
    expect(state.store.markDisputed).not.toHaveBeenCalled();
  });
  it("a correction Charles confirmed goes through, whoever wrote the old record", async () => {
    const state = mockState("claude-code");
    const r = await commitKnowledge(state, correction({ author: "astra", charlesConfirmed: true }));
    expect(r.supersededIds).toEqual(["memory:old1"]);
    expect(state.store.markDisputed).not.toHaveBeenCalled();
  });
  it("when the author cannot be read, nothing is replaced", async () => {
    const state = mockState("claude-code");
    (state.store.getProvenance as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("db down"));
    const r = await commitKnowledge(state, correction({ author: "claude-code" }));
    expect(r.supersededIds).toEqual([]);
    expect(r.disputedIds).toEqual(["memory:old1"]);
  });
  it("a correction with no named author behaves as it did before 1.0", async () => {
    const state = mockState("astra");
    const r = await commitKnowledge(state, correction(undefined));
    expect(r.supersededIds).toEqual(["memory:old1"]);
  });
});

const session = (agent: string) => ({ sessionId: "s1", agent, agentModel: "" }) as unknown as SessionState;
const body = async (p: Promise<{ content: Array<{ text: string }> }>) => (await p).content[0]!.text;

describe("record_finding contributions", () => {
  it("an inference is never stored as verified", async () => {
    const state = mockState(undefined);
    await handleRecordFinding(state, session("astra"), { finding_type: "inference", text: "He prefers launches on a Friday.", verified: true });
    const arg = (state.store.stampProvenance as ReturnType<typeof vi.fn>).mock.calls[0]![1];
    expect(arg.verified).toBe(false);
  });
  it("carries source, date and privacy into the record, and a claimed confirmation is not stored", async () => {
    const state = mockState(undefined);
    const out = JSON.parse(await body(handleRecordFinding(state, session("astra"), {
      finding_type: "preference", text: "He wants premium sites with motion, never a template.", source: "chatgpt-memory",
      original_date: "2025-06-01", charles_confirmed: true, privacy: "business", confidence: 0.9,
    })));
    const arg = (state.store.stampProvenance as ReturnType<typeof vi.fn>).mock.calls[0]![1];
    expect(arg).toMatchObject({ author: "astra", source: "chatgpt-memory", originalDate: "2025-06-01", privacy: "business", confidence: 0.9 });
    expect(arg.charlesConfirmed).toBeUndefined();
    expect(out.owner_note).toContain("a claim is not an approval");
  });
});

describe("import_memories", () => {
  const item = { text: "His agency is CAN Web Management and it pays the bills for now.", kind: "fact", privacy: "business" };
  it("stores each item under the contributor, imported, never verified", async () => {
    const state = mockState(undefined);
    const out = JSON.parse(await body(handleImportMemories(state, session("astra"), { source: "chatgpt-memory", items: [{ ...item, verified: true, original_date: "2024-11-02" }] })));
    expect(out).toMatchObject({ ok: true, contributor: "astra", added: 1, already_known: 0, refused: 0 });
    const arg = (state.store.stampProvenance as ReturnType<typeof vi.fn>).mock.calls[0]![1];
    expect(arg).toMatchObject({ author: "astra", verified: false, imported: true, source: "chatgpt-memory", originalDate: "2024-11-02", privacy: "business" });
  });
  it("refuses an item with no privacy class, a bad kind or thin text, and keeps the good ones", async () => {
    const state = mockState(undefined);
    const out = JSON.parse(await body(handleImportMemories(state, session("astra"), { source: "chatgpt-memory", items: [
      item, { ...item, privacy: undefined }, { ...item, kind: "rumor" }, { ...item, text: "short" },
    ] })));
    expect(out).toMatchObject({ ok: false, added: 1, refused: 3 });
    expect(out.results[1].refused).toContain("privacy is required");
  });
  it("text already in the memory is reported as known and keeps its first author", async () => {
    const state = mockState(undefined);
    (state.store.queryFirst as ReturnType<typeof vi.fn>).mockResolvedValueOnce([{ id: "memory:corr1" }]);
    const out = JSON.parse(await body(handleImportMemories(state, session("astra"), { source: "chatgpt-memory", items: [item] })));
    expect(out).toMatchObject({ added: 0, already_known: 1 });
  });
  it("needs a named contributor, a source and a sane batch size", async () => {
    const state = mockState(undefined);
    expect(await body(handleImportMemories(state, session(""), { source: "x", items: [item] }))).toContain("named contributor");
    expect(await body(handleImportMemories(state, session("astra"), { items: [item] }))).toContain("`source` is required");
    expect(await body(handleImportMemories(state, session("astra"), { source: "x", items: new Array(IMPORT_MAX_ITEMS + 1).fill(item) }))).toContain("at most");
    expect(state.store.createMemory).not.toHaveBeenCalled();
  });
  it("never supersedes or disputes anything", async () => {
    const state = mockState("claude-code");
    await handleImportMemories(state, session("astra"), { source: "chatgpt-memory", items: [item, { ...item, text: item.text + " Second item." }] });
    expect(state.store.markDisputed).not.toHaveBeenCalled();
    expect(state.store.relate).not.toHaveBeenCalledWith(expect.anything(), "supersedes", expect.anything());
  });
});

describe("the supersede tool tells the caller a dispute was opened", () => {
  it("names the disputed record and how to settle it", async () => {
    const state = mockState("claude-code");
    // Resolve by text: one exact-content memory candidate.
    (state.store.queryFirst as ReturnType<typeof vi.fn>).mockImplementation(async (sql: string) =>
      sql.includes("FROM memory") && sql.includes("similarity") ? [{ id: "memory:old1", score: 0.99, content: "the map has 145 paths" }] : []);
    const out = JSON.parse(await body(handleSupersede(state, session("astra"), { old_text: "the map has 145 paths", new_text: "the map has 146 paths" })));
    expect(out.disputed_ids).toEqual(["memory:old1"]);
    expect(out.superseded_ids).toEqual([]);
    expect(out.message).toContain("Kept as a dispute");
  });
});

describe("a restricted agent's desk", () => {
  class Desk {
    rows = new Map<string, Record<string, unknown>>(); n = 0;
    isAvailable() { return true; }
    async queryFirst<T>(sql: string, b: Record<string, unknown> = {}): Promise<T[]> {
      if (sql.startsWith("CREATE desk_item")) { const id = `desk_item:t${++this.n}`; const row = { ...(b.record as object), id }; this.rows.set(id, row); return [row as T]; }
      const one = sql.match(/^SELECT \* FROM (desk_item:\w+)$/);
      if (one) { const r = this.rows.get(one[1]!); return r ? [{ ...r } as T] : []; }
      let out = [...this.rows.values()];
      if (sql.includes("(to = $only OR author = $only)")) out = out.filter((r) => r.to === b.only || r.author === b.only);
      return out as T[];
    }
    async queryExec(): Promise<void> { /* not exercised */ }
  }
  let desk: Desk;
  let state: GlobalPluginState;
  beforeEach(() => { desk = new Desk(); state = { store: desk } as unknown as GlobalPluginState; _resetAccessCache(); process.env.SOULD_ACCESS_FILE = "/nonexistent/access.json"; });
  afterEach(() => { delete process.env.SOULD_ACCESS_FILE; _resetAccessCache(); });

  it("sees items left for it by name or written by it, and nothing else", async () => {
    const post = (agent: string, to: string | undefined, title: string) => body(handleDesk(state, session(agent), { action: "post", kind: "question", title, body: "Details of the question go here.", to }));
    const forAstra = (await post("claude-code", "astra", "For Astra: check the gift page wording")).match(/desk_item:\w+/)![0];
    const forCodex = (await post("claude-code", "codex", "For Codex: the custody timeline file")).match(/desk_item:\w+/)![0];
    await post("claude-code", undefined, "For anyone: bank balance review");
    await post("astra", "claude-code", "From Astra: is the hub count live?");

    const list = await body(handleDesk(state, session("astra"), { action: "list", status: "all" }));
    expect(list).toContain("For Astra");
    expect(list).toContain("From Astra");
    expect(list).not.toContain("custody");
    expect(list).not.toContain("bank balance");

    expect(await body(handleDesk(state, session("astra"), { action: "read", id: forAstra }))).toContain("Details of the question");
    expect(await body(handleDesk(state, session("astra"), { action: "read", id: forCodex }))).toBe(`Desk: ${forCodex} was not left for astra.`);
    // a local agent still sees the whole desk
    expect(await body(handleDesk(state, session("codex"), { action: "list" }))).toContain("bank balance");
  });
});

describe("recall for an agent without full access", () => {
  const rows = [
    ...Array.from({ length: 30 }, (_, i) => ({ id: `memory:u${i}`, text: `unclassified private note ${i}`, score: 0.95 - i * 0.005, table: "memory" })),
    { id: "memory:biz", text: "the agency pays the bills", score: 0.6, table: "memory" },
    { id: "memory:legal", text: "the custody order", score: 0.59, table: "memory" },
    { id: "memory:own", text: "what the remote agent wrote itself", score: 0.58, table: "memory" },
    { id: "turn:t1", text: "a conversation turn", score: 0.99, table: "turn" },
    { id: "concept:c1", text: "a concept", score: 0.98, table: "concept" },
  ];
  const provenance = new Map<string, Record<string, unknown>>([
    ["memory:biz", { author: "claude-code", privacy: "business", verify_status: "verified" }],
    ["memory:legal", { author: "claude-code", privacy: "legal", verify_status: "verified" }],
    ["memory:own", { author: "astra", verify_status: "assumed" }],
  ]);
  async function run(agent: string, getProvenance = async (ids: string[]) => new Map(ids.filter((i) => provenance.has(i)).map((i) => [i, provenance.get(i)!]))) {
    const { createRecallToolDef, RESTRICTED_SEARCH_DEPTH } = await import("../src/engine/tools/recall.js");
    const { SessionState } = await import("../src/engine/state.js");
    const seen: Array<Record<string, number>> = [];
    const state = {
      store: {
        isAvailable: () => true,
        vectorSearch: async (_v: number[], _s: string, limits: Record<string, number>) => { seen.push(limits); return rows.filter((r) => (limits[r.table] ?? 0) > 0); },
        graphExpand: async () => [],
        recordRetrievalOutcome: async () => {},
        getProvenance,
      },
      embeddings: { isAvailable: () => true, embed: async () => new Array(1024).fill(0) },
    } as unknown as GlobalPluginState;
    const s = new SessionState("s-access", "k");
    s.agent = agent;
    const out = await createRecallToolDef(state, s).execute("c1", { query: "bills", limit: 5 });
    return { text: (out.content[0] as { text: string }).text, limits: seen[0]!, depth: RESTRICTED_SEARCH_DEPTH };
  }
  beforeEach(() => { _resetAccessCache(); process.env.SOULD_ACCESS_FILE = "/nonexistent/access.json"; });
  afterEach(() => { delete process.env.SOULD_ACCESS_FILE; _resetAccessCache(); });

  it("searches memories only, deeper than the limit, and returns what the policy allows though 30 private notes rank higher", async () => {
    const r = await run("astra");
    expect(r.limits).toMatchObject({ turn: 0, concept: 0, artifact: 0, memory: r.depth });
    expect(r.text).toContain("the agency pays the bills");
    expect(r.text).toContain("by:claude-code verified");
    expect(r.text).toContain("what the remote agent wrote itself");
    expect(r.text).not.toContain("custody");
    expect(r.text).not.toContain("unclassified private note");
    expect(r.text).not.toContain("conversation turn");
    expect(r.text).toMatch(/^Found 2 results/);
  });
  it("hands over nothing when the classes cannot be read", async () => {
    const r = await run("astra", async () => { throw new Error("db down"); });
    expect(r.text).toMatch(/^No memories found/);
    expect(r.text).not.toContain("pays the bills");
  });
  it("a local agent's recall is unchanged", async () => {
    const r = await run("claude-code");
    expect(r.limits.memory).toBe(5);
    expect(r.limits.turn).toBe(5);
    expect(r.text).toMatch(/^Found 5 results/);
  });
});
