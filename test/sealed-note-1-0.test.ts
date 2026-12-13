/**
 * Sould 1.0 sealed notes: test secrets and answer keys that must never appear in an automatic
 * briefing. Each test is a way one could leak, or be read by someone it was not given to.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { sealWrite, sealRetire, sealList, SEALED_MAX } from "../src/engine/sealed.js";
import { cleanScope, _resetAccessCache } from "../src/engine/access.js";
import { scopedRecall } from "../src/engine/tools/recall.js";
import { deskPost, deskShared } from "../src/engine/desk.js";

type Row = Record<string, unknown>;
class Store {
  tables: Record<string, Map<string, Row>> = { sealed_note: new Map(), memory: new Map(), desk_item: new Map() };
  asked: string[] = [];
  n = 0;
  isAvailable() { return true; }
  async queryExec() { /* unused */ }
  async queryFirst<T>(sql: string, b: Row = {}): Promise<T[]> {
    this.asked.push(sql);
    const create = sql.match(/^CREATE (sealed_note|desk_item) CONTENT \$record/);
    if (create) { const id = `${create[1]}:n${++this.n}`; this.tables[create[1]!]!.set(id, { ...(b.record as Row), id }); return [{ ...(this.tables[create[1]!]!.get(id)!) } as T]; }
    const one = sql.match(/^SELECT id, text, active(?:, privacy, author)? FROM ((sealed_note|memory):\w+)$/);
    if (one) { const r = this.tables[one[2]!]!.get(one[1]!); return r ? [{ ...r } as T] : []; }
    const up = sql.match(/^UPDATE (sealed_note:\w+) SET active = false/);
    if (up) { const r = this.tables.sealed_note!.get(up[1]!); if (!r) return []; r.active = false; return [{ id: up[1] } as T]; }
    if (sql.startsWith("SELECT id, label, privacy, author, active, created_at FROM sealed_note")) return [...this.tables.sealed_note!.values()].map((r) => { const { text: _t, ...rest } = r; return rest as T; });
    if (sql.startsWith("SELECT * FROM desk_item WHERE")) return [...this.tables.desk_item!.values()].filter((r) => r.to === b.agent && r.status !== "closed").map((r) => ({ ...r })) as T[];
    throw new Error("unexpected query: " + sql);
  }
}
let db: Store;
beforeEach(() => { db = new Store(); _resetAccessCache(); process.env.SOULD_ACCESS_FILE = "/nonexistent/access.json"; });
afterEach(() => { delete process.env.SOULD_ACCESS_FILE; _resetAccessCache(); });
const SECRET = "the check phrase is QWER-TYUP-ASDF-GHJK";
const seal = (over: Row = {}) => sealWrite(db, { text: SECRET, privacy: "general", author: "claude-code", label: "check phrase", ...over });

describe("where a sealed note lives", () => {
  it("is written to its own table and never to memory", async () => {
    const out = await seal();
    expect(out.id).toMatch(/^sealed_note:/);
    expect(db.tables.memory!.size).toBe(0);
    expect(db.asked.every((q) => !/\bmemory\b/.test(q))).toBe(true);
    expect(JSON.stringify(out)).not.toContain("QWER");
  });
  it("no code that searches, briefs, extracts or consolidates names the table", () => {
    // The only source files allowed to mention sealed_note. Anything else that starts reading it fails here.
    const allowed = new Set(["engine/sealed.ts", "engine/access.ts", "engine/desk.ts", "engine/tools/recall.ts", "engine/schema.surql", "daemon/index.ts"]);
    const root = join(__dirname, "..", "src");
    const found: string[] = [];
    const walk = (dir: string) => { for (const f of readdirSync(dir)) { const p = join(dir, f); if (statSync(p).isDirectory()) walk(p); else if (/\.(ts|surql)$/.test(f) && /sealed_note|sealed\.js/.test(readFileSync(p, "utf8"))) found.push(p.slice(root.length + 1).replace(/\\/g, "/")); } };
    walk(root);
    expect(found.filter((f) => !allowed.has(f))).toEqual([]);
    // And in recall, the table is reachable only through the by-id read for access keys.
    const recall = readFileSync(join(root, "engine/tools/recall.ts"), "utf8");
    expect(recall.match(/sealed_note/g)).toHaveLength(1);
    expect(recall).toContain("if (!/^(memory|sealed_note):[A-Za-z0-9_]+$/.test(id)) continue;");
  });
  it("the list shows labels and never the text", async () => {
    await seal();
    const list = await sealList(db);
    expect(list[0]).toMatchObject({ label: "check phrase", privacy: "general", author: "claude-code", active: true });
    expect(JSON.stringify(list)).not.toContain("QWER");
  });
});

describe("what a sealed note needs", () => {
  it("a privacy class, an author and real text", async () => {
    await expect(seal({ privacy: "" })).rejects.toThrow(/privacy class/);
    await expect(seal({ privacy: "everyone" })).rejects.toThrow(/privacy class/);
    await expect(seal({ author: "" })).rejects.toThrow(/who wrote/);
    await expect(seal({ text: "x" })).rejects.toThrow(/characters/);
    await expect(seal({ text: "x".repeat(SEALED_MAX + 1) })).rejects.toThrow(/characters/);
    expect(db.tables.sealed_note!.size).toBe(0);
  });
});

describe("who reads a sealed note", () => {
  it("a key that names it, by id", async () => {
    const { id } = await seal();
    expect(cleanScope({ memories: [id] })!.memories).toEqual([id]);
    expect((await scopedRecall(db, [id])).content[0]!.text).toContain("QWER-TYUP-ASDF-GHJK");
    expect((await scopedRecall(db, [])).content[0]!.text).toBe("This access key reads no memories.");
    expect((await scopedRecall(db, ["sealed_note:other"])).content[0]!.text).toBe("This access key reads no memories.");
  });
  it("the agent a desk item carrying it is addressed to, under the same privacy check", async () => {
    const { id } = await seal();
    const legal = await seal({ privacy: "legal" });
    await deskPost(db, { agent: "claude-code" }, { kind: "question", title: "A question", body: "What is the phrase?", to: "astra", attach: [id] });
    expect((await deskShared(db, "astra")).map((s) => s.id)).toEqual([id]);
    expect(await deskShared(db, "codex")).toEqual([]);
    await expect(deskPost(db, { agent: "claude-code" }, { kind: "question", title: "A question", body: "What is the phrase?", to: "astra", attach: [legal.id] })).rejects.toThrow(/may not read/);
  });
  it("nobody, once it is retired", async () => {
    const { id } = await seal();
    await deskPost(db, { agent: "claude-code" }, { kind: "question", title: "A question", body: "What is the phrase?", to: "astra", attach: [id] });
    expect(await sealRetire(db, id)).toBe(true);
    expect((await scopedRecall(db, [id])).content[0]!.text).toBe("This access key reads no memories.");
    expect(await deskShared(db, "astra")).toEqual([]);
    await expect(sealRetire(db, "memory:abc")).rejects.toThrow(/not a sealed note/);
    expect(await sealRetire(db, "sealed_note:nope")).toBe(false);
  });
});
