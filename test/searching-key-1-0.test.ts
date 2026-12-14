/**
 * Sould 1.0.8 searching access key: recall on a key the owner approved as "search" also runs the
 * class-filtered search an outside agent gets, and nothing more. A key without it behaves exactly
 * as before: no search at all.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { cleanScope, keySearchAccess, mayRead, _resetAccessCache, type KeyScope } from "../src/engine/access.js";
import { actionContent as normalize, describe as describeApproval, digestOf } from "../src/engine/owner.js";
import type { GlobalPluginState } from "../src/engine/state.js";

const allRows = [
  ...Array.from({ length: 30 }, (_, i) => ({ id: `memory:u${i}`, text: `unclassified private note ${i}`, score: 0.95 - i * 0.005, table: "memory" })),
  { id: "memory:biz", text: "the agency pays the bills", score: 0.6, table: "memory" },
  { id: "memory:legal", text: "the custody order", score: 0.59, table: "memory" },
  { id: "turn:t1", text: "a conversation turn", score: 0.99, table: "turn" },
  { id: "concept:c1", text: "a concept", score: 0.98, table: "concept" },
];
const provenance = new Map<string, Record<string, unknown>>([
  ["memory:biz", { author: "claude-code", privacy: "business", verify_status: "verified" }],
  ["memory:legal", { author: "claude-code", privacy: "legal", verify_status: "verified" }],
]);

async function run(scope: KeyScope | undefined, opts: { getProvenance?: (ids: string[]) => Promise<Map<string, Record<string, unknown>>>; embeddings?: boolean; rows?: typeof allRows } = {}) {
  const rows = opts.rows ?? allRows;
  const { createRecallToolDef } = await import("../src/engine/tools/recall.js");
  const { SessionState } = await import("../src/engine/state.js");
  const seen: Array<Record<string, number>> = [];
  const named = new Map<string, Record<string, unknown>>([["memory:named1", { text: "a memory named on the key", active: true }]]);
  const state = {
    store: {
      isAvailable: () => true,
      vectorSearch: async (_v: number[], _s: string, limits: Record<string, number>) => { seen.push(limits); return rows.filter((r) => (limits[r.table] ?? 0) > 0); },
      graphExpand: async () => [{ id: "concept:n1", text: "a graph neighbour", table: "concept", score: 0.9 }],
      recordRetrievalOutcome: async () => {},
      getProvenance: opts.getProvenance ?? (async (ids: string[]) => new Map(ids.filter((i) => provenance.has(i)).map((i) => [i, provenance.get(i)!]))),
      queryFirst: async (sql: string) => {
        const m = sql.match(/^SELECT id, text, active FROM (memory:\w+)$/);
        if (m) return named.has(m[1]!) ? [{ id: m[1], ...named.get(m[1]!)! }] : [];
        return [];   // desk lookups for a standing key: nothing attached
      },
    },
    embeddings: { isAvailable: () => opts.embeddings !== false, embed: async () => new Array(1024).fill(0) },
  } as unknown as GlobalPluginState;
  const s = new SessionState("s-key", "k");
  s.agent = "astra";
  (s as unknown as { scope?: KeyScope }).scope = scope;
  const out = await createRecallToolDef(state, s).execute("c1", { query: "bills", scope: "turns", limit: 5 });
  return { text: (out.content[0] as { text: string }).text, searches: seen, details: out.details as { ids?: string[]; count?: number } | null };
}

beforeEach(() => { _resetAccessCache(); process.env.SOULD_ACCESS_FILE = "/nonexistent/access.json"; });
afterEach(() => { delete process.env.SOULD_ACCESS_FILE; _resetAccessCache(); });

describe("the search flag on a key scope", () => {
  it("only the exact value true makes a key searching", () => {
    expect(cleanScope({ search: true })!.search).toBe(true);
    for (const v of ["true", 1, "yes", {}, [], null, false]) expect(cleanScope({ search: v })!.search).toBeUndefined();
    expect(cleanScope("search")!.search).toBeUndefined();
    expect(cleanScope({ standing: true })!.search).toBeUndefined();
  });
  it("a searching key never reads everything and never reads the unclassified, whatever the policy says", () => {
    const wide = { agents: { astra: { classes: ["*"] } } };
    const a = keySearchAccess("astra", wide);
    expect(a.all).toBe(false);
    expect([...a.classes].sort()).toEqual(["business", "general"]);
    expect(mayRead(a, "")).toBe(false);
    expect(mayRead(a, "legal")).toBe(false);
    const loose = keySearchAccess("astra", { agents: { astra: { classes: ["general"], unclassified: true } } });
    expect([...loose.classes]).toEqual(["general"]);
    expect(mayRead(loose, undefined)).toBe(false);
    // Even a local agent's name on a key gets the outside default.
    expect(keySearchAccess("claude-code", {}).all).toBe(false);
  });
});

describe("the owner approves a searching key knowingly", () => {
  const base = { name: "astra-desk", agent: "astra", standing: true };
  it("the request says in plain words what search includes and what it never includes", () => {
    const c = normalize("issue_key", { ...base, search: true });
    expect(c.search).toBe(true);
    const shown = describeApproval("issue_key", c);
    expect(shown).toContain("searching key");
    expect(shown).toContain("general and business");
    expect(shown).toContain("cannot read a memory that has no privacy class");
    expect(shown).toContain("conversation history");
    expect(shown).not.toContain("It cannot search,");
  });
  it("a key asked for without search is exactly what it was before: same content, same digest, same wording", () => {
    const c = normalize("issue_key", base);
    expect(c).toEqual({ name: "astra-desk", agent: "astra", memories: [], desk: [], standing: true });
    expect("search" in c).toBe(false);
    expect(describeApproval("issue_key", c)).toContain("It cannot search, save, replace or see anything else.");
    expect(digestOf("issue_key", c)).not.toBe(digestOf("issue_key", normalize("issue_key", { ...base, search: true })));
  });
  it("search must be a real true or false, and a search-only key is allowed", () => {
    expect(() => normalize("issue_key", { ...base, search: "yes" })).toThrow(/"search" must be true or false/);
    expect(normalize("issue_key", { name: "astra-read", agent: "astra", search: true })).toEqual({ name: "astra-read", agent: "astra", memories: [], desk: [], search: true });
    expect(() => normalize("issue_key", { name: "astra-read", agent: "astra" })).toThrow(/needs "memories"/);
  });
});

describe("recall on a key", () => {
  it("a key without search still searches nothing, whatever it asks for", async () => {
    const r = await run({ memories: ["memory:named1"], desk: [], standing: true, key: "astra-desk" });
    expect(r.searches).toHaveLength(0);
    expect(r.text).toContain("a memory named on the key");
    expect(r.text).not.toContain("pays the bills");
  });
  it("a searching key gets the memories its policy allows, and only memories, though it asked for turns", async () => {
    const r = await run({ memories: ["memory:named1"], desk: [], standing: true, search: true, key: "astra-desk" });
    expect(r.searches[0]).toMatchObject({ turn: 0, concept: 0, artifact: 0, reflection: 0 });
    expect(r.searches[0]!.memory).toBeGreaterThan(5);
    expect(r.text).toContain("the agency pays the bills");
    expect(r.text).toContain("a memory named on the key");
    expect(r.text).not.toContain("custody");
    expect(r.text).not.toContain("unclassified private note");
    expect(r.text).not.toContain("conversation turn");
    expect(r.text).not.toContain("a concept");
    expect(r.text).not.toContain("graph neighbour");
    expect(r.details!.ids).toEqual(["memory:biz", "memory:named1"]);
  });
  it("a policy that gives the agent everything does not widen its key", async () => {
    process.env.SOULD_ACCESS_FILE = new URL("./fixtures/access-astra-all.json", import.meta.url).pathname;
    _resetAccessCache();
    const r = await run({ memories: [], desk: [], search: true, key: "astra-read" });
    expect(r.text).toContain("the agency pays the bills");
    expect(r.text).not.toContain("custody");
    expect(r.text).not.toContain("unclassified private note");
  });
  it("hands over no search result when the classes cannot be read, and still the named memory", async () => {
    const r = await run({ memories: ["memory:named1"], desk: [], search: true, key: "astra-read" }, { getProvenance: async () => { throw new Error("db down"); } });
    expect(r.text).not.toContain("pays the bills");
    expect(r.text).toContain("a memory named on the key");
  });
  it("with the search engine down, the named memory is still handed over", async () => {
    const r = await run({ memories: ["memory:named1"], desk: [], search: true, key: "astra-read" }, { embeddings: false });
    expect(r.text).toContain("Memory system unavailable");
    expect(r.text).toContain("a memory named on the key");
  });
});

describe("a restricted reader learns nothing from what is withheld (1.0.9)", () => {
  const key: KeyScope = { memories: [], desk: [], search: true, key: "astra-read" };
  const visible = allRows.filter((r) => r.id === "memory:biz");
  const hidden = allRows.filter((r) => r.id !== "memory:biz");
  it("nothing visible: the answer is identical with no hidden matches and with 33 of them", async () => {
    const none = await run(key, { rows: [] });
    const many = await run(key, { rows: hidden });
    expect(many.text).toBe(none.text);
    expect(many.details).toEqual(none.details);
    expect(many.text.startsWith('No memories found matching "bills".\n')).toBe(true);
    expect(many.text).not.toMatch(/outside|exist|withheld|\d+ result/);
  });
  it("one visible record: the answer, count and order are identical whatever is hidden beside it", async () => {
    const alone = await run(key, { rows: visible });
    const crowded = await run(key, { rows: [...hidden, ...visible] });
    expect(crowded.text).toBe(alone.text);
    expect(crowded.details).toEqual(alone.details);
  });
});
