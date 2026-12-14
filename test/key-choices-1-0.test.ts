/**
 * Sould 1.0.10 key choices: the owner opens parts of the memory to an access key one by one
 * (privacy classes, unclassified memories, conversation history, the rest of the graph) and
 * may let it save in named classes. A record that mentions a credential never reaches a key.
 * Every secret below is synthetic and built from parts.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { cleanScope, keyTools, keyReadAccess, mentionsCredential, mayRead, _resetAccessCache, KEY_IMPORT_PER_DAY, type KeyScope } from "../src/engine/access.js";
import { actionContent, describe as describeApproval, digestOf } from "../src/engine/owner.js";
import { gatewayTools } from "../src/gateway/index.js";
import { scopedCall } from "../src/engine/access-log.js";
import type { GlobalPluginState } from "../src/engine/state.js";

const attachedNow: Array<{ id: string; text: string; item: string }> = [];
vi.mock("../src/engine/desk.js", async (orig) => ({ ...(await orig() as Record<string, unknown>), deskShared: vi.fn(async () => attachedNow) }));
vi.mock("../src/engine/commit.js", () => ({ commitKnowledge: vi.fn(async () => ({ id: "memory:new1" })) }));

const FAKE = {
  stripe: "sk" + "_live_" + "SYNTHETIC0000FAKE",
  openai: "sk" + "-proj-" + "SYNTHETICsyntheticSYNTH",
  github: "gh" + "p_" + "SYNTHETIC0123456789",
  aws: "AK" + "IA" + "SYNTHETIC0123456",
  jwt: "ey" + "JSYNTHETICheader.SYNTHETICbody.sig",
  pem: "-----BEGIN " + "RSA PRIVATE KEY-----",
  env: "FTP" + "_PASS=synthetic-value",
  url: "ftp://someone:" + "synthetic@files.example.test/",
  blob: "Zm9v".repeat(12),
  sould: "sould" + "_key_SYNTHETIC",
};
const secretRows = [
  { id: "memory:s1", text: `the stripe value is ${FAKE.stripe}`, score: 0.999, table: "memory" },
  { id: "memory:s2", text: "the server password is on the sticky note", score: 0.998, table: "memory" },
  { id: "turn:s3", text: `paste this: ${FAKE.env}`, score: 0.997, table: "turn" },
  { id: "concept:s4", text: `deploys use ${FAKE.github}`, score: 0.996, table: "concept" },
  { id: "artifact:s5", text: "the deploy file thing.pem", score: 0.995, table: "artifact" },
  { id: "reflection:s6", text: "lesson: never print the api key", score: 0.994, table: "reflection" },
];
const plainRows = [
  { id: "memory:gen", text: "he likes plain sentences", score: 0.7, table: "memory" },
  { id: "memory:biz", text: "the agency pays the bills", score: 0.69, table: "memory" },
  { id: "memory:fam", text: "a family note", score: 0.68, table: "memory" },
  { id: "memory:leg", text: "the custody order", score: 0.67, table: "memory" },
  { id: "memory:none", text: "an old note with no class", score: 0.66, table: "memory" },
  { id: "memory:own", text: "astra wrote this family note", score: 0.65, table: "memory" },
  { id: "turn:t1", text: "a conversation turn", score: 0.64, table: "turn" },
  { id: "concept:c1", text: "a concept", score: 0.63, table: "concept" },
  { id: "artifact:a1", text: "a file path", score: 0.62, table: "artifact" },
];
const provenance = new Map<string, Record<string, unknown>>([
  ["memory:gen", { author: "claude-code", privacy: "general" }],
  ["memory:biz", { author: "claude-code", privacy: "business" }],
  ["memory:fam", { author: "claude-code", privacy: "family" }],
  ["memory:leg", { author: "claude-code", privacy: "legal" }],
  ["memory:own", { author: "astra", privacy: "family" }],
  ["memory:s1", { author: "claude-code", privacy: "business" }],
  ["memory:s2", { author: "claude-code", privacy: "general" }],
]);
const ALL: KeyScope = { memories: [], desk: [], key: "k", reads: { classes: ["general", "business", "personal", "family", "legal", "financial"], unclassified: true, history: true, knowledge: true } };

async function run(scope: KeyScope | undefined, rows = [...secretRows, ...plainRows], ask: { scope?: string; agent?: string } = {}) {
  const { createRecallToolDef } = await import("../src/engine/tools/recall.js");
  const { SessionState } = await import("../src/engine/state.js");
  const pick = (limits: Record<string, number>) => rows.filter((r) => (limits[r.table] ?? 0) > 0);
  const state = {
    store: {
      isAvailable: () => true,
      vectorSearch: async (_v: number[], _s: string, limits: Record<string, number>) => pick(limits),
      fulltextSearch: async (_t: string, limits: Record<string, number>) => pick(limits),
      graphExpand: async () => [{ id: "concept:n1", text: `neighbour holding ${FAKE.aws}`, table: "concept", score: 0.9 }, { id: "concept:n2", text: "a plain neighbour", table: "concept", score: 0.8 }],
      recordRetrievalOutcome: async () => {},
      getProvenance: async (ids: string[]) => new Map(ids.filter((i) => provenance.has(i)).map((i) => [i, provenance.get(i)!])),
      queryFirst: async () => [],
    },
    embeddings: { isAvailable: () => true, embed: async () => new Array(1024).fill(0) },
  } as unknown as GlobalPluginState;
  const s = new SessionState("s-key", "k");
  s.agent = ask.agent ?? "astra";
  (s as unknown as { scope?: KeyScope }).scope = scope;
  const out = await createRecallToolDef(state, s).execute("c1", { query: "note", scope: ask.scope ?? "all", limit: 15 });
  return { text: (out.content[0] as { text: string }).text, ids: ((out.details as { ids?: string[] } | null)?.ids ?? []).map(String), details: out.details };
}

beforeEach(() => { _resetAccessCache(); process.env.SOULD_ACCESS_FILE = "/nonexistent/access.json"; });
afterEach(() => { delete process.env.SOULD_ACCESS_FILE; _resetAccessCache(); });

describe("the credential rule", () => {
  it("catches every synthetic secret shape and the plain words", () => {
    for (const [name, v] of Object.entries(FAKE)) expect(mentionsCredential(`x ${v} y`), name).toBe(true);
    for (const t of ["his password", "the API key", "api_key", "a bearer header", "the .env file", "creds are in the vault", "ssh key", "2FA code", "one-time code", "astra-desk.token", "cPanel login", "secrets file", "the passphrase"]) expect(mentionsCredential(t), t).toBe(true);
    expect(mentionsCredential({ nested: { deep: FAKE.stripe } })).toBe(true);
  });
  it("lets ordinary text through", () => {
    for (const t of ["the agency pays the bills", "Sleep By The Beach has 985 listings", "he likes plain sentences", "commit 88c1b5c1 is live", ""]) expect(mentionsCredential(t), t).toBe(false);
    expect(mentionsCredential(undefined)).toBe(false);
  });
});

describe("key choices on a scope", () => {
  it("only exact values open anything, and unknown classes are dropped", () => {
    expect(cleanScope({ reads: { classes: ["general", "nonsense", "general"], history: "yes", unclassified: 1, knowledge: true } })!.reads).toEqual({ classes: ["general"], knowledge: true });
    for (const v of [true, "all", ["general"], null, {}, { classes: [] }, { classes: "*" }]) expect(cleanScope({ reads: v })!.reads).toBeUndefined();
    expect(cleanScope({ everything: true, contribute: true })).toEqual({ memories: [], desk: [] });
  });
  it("a key saves only in classes it reads, and gets the third tool only then", () => {
    expect(cleanScope({ reads: { classes: ["general"] }, writes: ["general", "legal"] })!.writes).toEqual(["general"]);
    expect(cleanScope({ writes: ["general"] })!.writes).toBeUndefined();
    expect(cleanScope({ search: true, writes: ["general"] })!.writes).toBeUndefined();
    expect([...keyTools(cleanScope({ reads: { classes: ["general"] } }))].sort()).toEqual(["desk", "recall"]);
    expect([...keyTools(cleanScope({ reads: { classes: ["general"] }, writes: ["general"] }))].sort()).toEqual(["desk", "import_memories", "recall"]);
    expect(gatewayTools(true).map((t) => t.name).sort()).toEqual(["desk", "recall"]);
    expect(gatewayTools(cleanScope({ reads: { classes: ["general"] }, writes: ["general"] })!).map((t) => t.name).sort()).toEqual(["desk", "import_memories", "recall"]);
  });
  it("the key's own choices decide, not the policy file", () => {
    const a = keyReadAccess(cleanScope({ reads: { classes: ["family"] } })!, "astra");
    expect(a.all).toBe(false);
    expect(mayRead(a, "family")).toBe(true);
    expect(mayRead(a, "business")).toBe(false);
    expect(mayRead(a, "")).toBe(false);
  });
});

describe("recall on a key with choices", () => {
  it("everything chosen: all plain rows of every kind, and no credential row anywhere", async () => {
    const out = await run(ALL);
    for (const id of ["memory:gen", "memory:biz", "memory:fam", "memory:leg", "memory:none", "turn:t1", "concept:c1", "artifact:a1"]) expect(out.ids, id).toContain(id);
    for (const r of secretRows) expect(out.ids, r.id).not.toContain(r.id);
    const whole = JSON.stringify(out);
    for (const v of Object.values(FAKE)) expect(whole).not.toContain(v);
    expect(whole).not.toMatch(/password|api key|\.pem|neighbour/i);
  });
  it("the answer is identical with and without the credential rows", async () => {
    const withSecrets = await run(ALL);
    const without = await run(ALL, plainRows);
    expect(withSecrets.text).toBe(without.text);
    expect(withSecrets.details).toEqual(without.details);
    const onlySecrets = await run(ALL, secretRows);
    expect(onlySecrets.text.split(/\r?\n/)[0]).toBe('No memories found matching "note".');
    expect(onlySecrets.text.split(/\r?\n/)[0]).toBe((await run(ALL, [])).text.split(/\r?\n/)[0]);
  });
  it("each choice opens only its own part", async () => {
    const k = (reads: KeyScope["reads"]): KeyScope => ({ memories: [], desk: [], key: "k", reads });
    expect((await run(k({ classes: ["business"] }))).ids).toEqual(["memory:biz"]);
    expect((await run(k({ classes: ["family", "legal"] }))).ids.sort()).toEqual(["memory:fam", "memory:leg", "memory:own"]);
    expect((await run(k({ classes: [], unclassified: true }))).ids).toEqual(["memory:none"]);
    expect((await run(k({ classes: [], history: true }))).ids).toEqual(["turn:t1"]);
    expect((await run(k({ classes: [], knowledge: true }))).ids.sort()).toEqual(["artifact:a1", "concept:c1"]);
    expect((await run(k({ classes: ["general"], history: true }), undefined, { scope: "turns" })).ids).toEqual(["turn:t1"]);
  });
  it("authorship does not open a class: a key does not read back its own note in a closed class", async () => {
    const out = await run({ memories: [], desk: [], key: "k", reads: { classes: ["general"] } });
    expect(out.ids).toEqual(["memory:gen"]);
  });
  it("skills are closed unless the rest of the graph was opened", async () => {
    const out = await run({ memories: [], desk: [], key: "k", search: true }, undefined, { scope: "skills" });
    expect(out.text.split(/\r?\n/)[0]).toBe('No skills found matching "note".');
  });
  it("a searching key without choices is what it was: classed memories by policy only", async () => {
    const out = await run({ memories: [], desk: [], key: "k", search: true });
    expect(out.ids.sort()).toEqual(["memory:biz", "memory:gen"]);
  });
  it("a local agent's recall is untouched by the credential rule", async () => {
    const out = await run(undefined, undefined, { agent: "claude-code" });
    expect(out.ids).toContain("memory:s1");
  });
});

describe("named and attached memories pass the credential filter too (1.0.11)", () => {
  it("a named memory that mentions a credential is left out, and the plain one is kept", async () => {
    const { scopedRecall } = await import("../src/engine/tools/recall.js");
    const rows: Record<string, string> = { "memory:plain": "a plain named note", "memory:sec": `named but holds ${FAKE.openai}` };
    const store = { isAvailable: () => true, queryFirst: async (sql: string) => { const m = sql.match(/FROM (memory:\w+)$/); return m && rows[m[1]!] ? [{ id: m[1], text: rows[m[1]!], active: true }] : []; } };
    const out = await scopedRecall(store as never, ["memory:plain", "memory:sec"]);
    expect((out.details as { ids: string[] }).ids).toEqual(["memory:plain"]);
    expect(JSON.stringify(out)).not.toContain(FAKE.openai);
  });
});

describe("what a key call returns and what the record keeps (1.0.11)", () => {
  it("an attached memory that mentions a credential is left out; the plain attachment is kept", async () => {
    const { scopedRecall } = await import("../src/engine/tools/recall.js");
    attachedNow.length = 0;
    attachedNow.push({ id: "memory:att1", text: "a plain attached note", item: "desk_item:d1" }, { id: "memory:att2", text: `attached but holds ${FAKE.jwt}`, item: "desk_item:d1" });
    const store = { isAvailable: () => true, queryFirst: async () => [] };
    const out = await scopedRecall(store as never, [], "astra");
    attachedNow.length = 0;
    expect((out.details as { ids: string[] }).ids).toEqual(["memory:att1"]);
    expect(out.content[0]!.text).toBe("This access key reads 1 memory:\n[memory:att1] (attached to desk_item:d1) a plain attached note");
    expect(JSON.stringify(out)).not.toContain(FAKE.jwt);
  });
  it("the record of a key call holds ids and no query text", async () => {
    const { keyAccessEntry } = await import("../src/engine/access-log.js");
    const result = { content: [{ type: "text", text: "Found 1 results" }], details: { count: 1, ids: ["memory:gen"], neighbor_count: 0 } };
    const entry = keyAccessEntry({ memories: [], desk: [], key: "k" }, "astra", "recall", { query: "a private question" }, result);
    expect(entry).toEqual({ key: "k", agent: "astra", tool: "recall", action: "recall", target: "", outcome: "allowed", returned: ["memory:gen"] });
    expect(JSON.stringify(entry)).not.toContain("private question");
  });
});

describe("the approval the owner reads", () => {
  const base = { name: "astra-desk", agent: "astra", standing: true };
  it("names every choice on its own line, where it goes, what is logged, and the limits of the filter", () => {
    const c = actionContent("issue_key", { ...base, service: "ChatGPT, run by OpenAI", reads: { classes: ["business", "general"], history: true }, writes: ["general"] });
    expect(c.reads).toEqual({ classes: ["general", "business"], history: true });
    const t = describeApproval("issue_key", c);
    for (const line of ['"astra" runs in ChatGPT, run by OpenAI.', "off this computer", "and complete conversation turns", "Memories classed general: YES", "Memories classed business: YES", "Memories classed family: no", "Memories classed legal: no", "Memories classed financial: no", "Memories classed personal: no",
      "whatever they are about): no", "word for word: YES", "reasoning notes and skills: no", "replace the usual search policy", "it may miss some and it blocks harmless records too", "desk items and replies is not filtered", "reading does not give this", "New memories classed: general.", `at most ${KEY_IMPORT_PER_DAY} in any 24 hours`, "does not stop a pasted piece of conversation", "The search text itself is not kept", "until you revoke it"]) expect(t, line).toContain(line);
    expect(t).not.toMatch(/NEVER SHOWN|never shown/);
    const plain = describeApproval("issue_key", actionContent("issue_key", { ...base, reads: { classes: ["general"] } }));
    expect(plain).toContain("reading does not give this)\nNothing.");
    expect(plain).toContain("runs in an outside service");
    expect(plain).not.toContain("complete conversation turns");
    expect(() => actionContent("issue_key", { ...base, service: "ChatGPT" })).toThrow(/goes with "reads"/);
  });
  it("a different choice is a different approval", () => {
    const d = (reads: unknown, writes?: unknown) => digestOf("issue_key", actionContent("issue_key", { ...base, reads, ...(writes ? { writes } : {}) }));
    const all = new Set([d({ classes: ["general"] }), d({ classes: ["general"], history: true }), d({ classes: ["general"], unclassified: true }), d({ classes: ["general"], knowledge: true }), d({ classes: ["general", "family"] }), d({ classes: ["general"] }, ["general"])]);
    expect(all.size).toBe(6);
  });
  it("a key asked for without choices has the content and wording it always had", () => {
    const c = actionContent("issue_key", { ...base, search: true });
    expect(Object.keys(c).sort()).toEqual(["agent", "desk", "memories", "name", "search", "standing"]);
    expect(describeApproval("issue_key", c)).toContain("It is a searching key.");
  });
  it("refuses loose input", () => {
    const bad = (extra: Record<string, unknown>, re: RegExp) => expect(() => actionContent("issue_key", { ...base, ...extra })).toThrow(re);
    bad({ reads: true }, /"reads" must be an object/);
    bad({ reads: { classes: ["everything"] } }, /reads\.classes/);
    bad({ reads: { classes: ["general"], history: "yes" } }, /reads\.history/);
    bad({ reads: { classes: ["general"], files: true } }, /takes only/);
    bad({ reads: { classes: [] } }, /opens nothing/);
    bad({ reads: { classes: ["general"] }, writes: ["legal"] }, /must also be in "reads\.classes"/);
    bad({ writes: ["general"] }, /must also be in "reads\.classes"/);
    bad({ reads: { classes: ["general"] }, writes: [] }, /"writes" must be a list/);
  });
});

describe("saving on a key", () => {
  const item = { text: "Charles calls the picks network the curated version of Google.", kind: "fact", privacy: "general" };
  async function save(scope: KeyScope | undefined, items: unknown[], today: number | Error = 0) {
    const { handleImportMemories } = await import("../src/tools/import-memories.js");
    const { SessionState } = await import("../src/engine/state.js");
    const state = { store: { queryFirst: async (sql: string) => { if (/imported_at/.test(sql)) { if (today instanceof Error) throw today; return [{ n: today }]; } return []; } }, embeddings: {} } as unknown as GlobalPluginState;
    const s = new SessionState("s-key", "k"); s.agent = "astra"; (s as unknown as { scope?: KeyScope }).scope = scope;
    return (await handleImportMemories(state, s, { source: "chatgpt-memory", items })).content[0]!.text;
  }
  const key: KeyScope = { memories: [], desk: [], key: "k", reads: { classes: ["general", "business"] }, writes: ["general"] };
  it("saves one item in an allowed class", async () => {
    const out = JSON.parse(await save(key, [item]));
    expect(out.added).toBe(1); expect(out.refused).toBe(0);
  });
  it("refuses a class outside the allowlist, a credential, an oversize item, two items, and a key that may not save", async () => {
    expect(await save(key, [{ ...item, privacy: "business" }])).toContain("may save only in: general");
    expect(await save(key, [{ ...item, privacy: "family" }])).toContain("may save only in: general");
    expect(await save(key, [{ ...item, text: `remember the value ${FAKE.stripe} for later use` }])).toContain("mentions a credential");
    expect(await save(key, [{ ...item, evidence: "it is in the .env file" }])).toContain("mentions a credential");
    expect(await save(key, [{ ...item, text: "long ".repeat(500) }])).toContain("2000 characters");
    expect(await save(key, [item, item])).toBe("Error: an access key saves one item per call.");
    expect(await save({ memories: [], desk: [], key: "k", search: true }, [item])).toBe("Error: this access key may not save memories.");
  });
  it("stops at the daily count, and when the count cannot be read", async () => {
    expect(await save(key, [item], KEY_IMPORT_PER_DAY)).toContain("which is its limit");
    expect(await save(key, [item], KEY_IMPORT_PER_DAY - 1)).toContain('"added": 1');
    expect(await save(key, [item], new Error("db down"))).toContain("nothing was saved");
  });
  it("import_memories on a key that may not save never runs", async () => {
    let ran = false;
    const store = { queryFirst: async () => [{ id: "x" }] };
    await scopedCall(store as never, { memories: [], desk: [], key: "k", search: true }, "astra", "import_memories", {}, async () => { ran = true; return {}; });
    expect(ran).toBe(false);
  });
});
