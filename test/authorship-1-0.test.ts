/**
 * Sould 1.0 authorship: a saved finding says who wrote it (claude-code, codex),
 * the model when known, and whether the writer checked it or is passing it on.
 * The first writer keeps authorship when a second model re-saves the same text,
 * so two models repeating one claim still read as one source.
 */

import { describe, it, expect, vi } from "vitest";
import { resolveAgentIdentity, cleanIdentityToken } from "../src/shared/agent-identity.js";
import { commitKnowledge } from "../src/engine/commit.js";
import { handleRecordFinding } from "../src/tools/record-finding.js";
import { SurrealStore } from "../src/engine/surreal.js";
import type { GlobalPluginState, SessionState } from "../src/engine/state.js";

describe("resolveAgentIdentity", () => {
  it("an explicit SOULD_AGENT pin wins, even inside Claude Code", () => {
    expect(resolveAgentIdentity({ SOULD_AGENT: "codex", CLAUDE_CODE_SESSION_ID: "abc" }).agent).toBe("codex");
  });
  it("Claude Code's own markers mean claude-code", () => {
    expect(resolveAgentIdentity({ CLAUDE_CODE_SESSION_ID: "abc" }).agent).toBe("claude-code");
    expect(resolveAgentIdentity({ CLAUDECODE: "1" }).agent).toBe("claude-code");
  });
  it("an unrecognized host is unknown, never guessed", () => {
    expect(resolveAgentIdentity({}).agent).toBe("unknown");
  });
  it("reports the model only when the host exposes it", () => {
    expect(resolveAgentIdentity({ SOULD_AGENT: "codex" }).model).toBe("");
    expect(resolveAgentIdentity({ SOULD_AGENT: "codex", SOULD_MODEL: "GPT-5.4" }).model).toBe("gpt-5.4");
    expect(resolveAgentIdentity({ CLAUDECODE: "1", ANTHROPIC_MODEL: "claude-fable-5-2" }).model).toBe("claude-fable-5-2");
  });
  it("cleans tokens to a safe set and length", () => {
    expect(cleanIdentityToken("  Codex; DROP TABLE memory  ")).toBe("codexdroptablememory");
    expect(cleanIdentityToken("x".repeat(200)).length).toBe(64);
    expect(cleanIdentityToken(undefined)).toBe("");
  });
});

function mockState() {
  const store = {
    isAvailable: () => true,
    createMemory: vi.fn(async () => "memory:m1"),
    relate: vi.fn(async () => true),
    queryFirst: vi.fn(async () => []),
    stampProvenance: vi.fn(async () => undefined),
    getProvenance: vi.fn(async () => new Map([["memory:m1", { author: "codex", verify_status: "assumed" }]])),
  };
  const embeddings = { isAvailable: () => true, embed: vi.fn(async () => new Array(1024).fill(0.1)) };
  return { store, embeddings } as unknown as GlobalPluginState & { store: typeof store };
}

describe("commitKnowledge memory provenance", () => {
  it("stamps the row when the caller knows who is writing", async () => {
    const state = mockState();
    await commitKnowledge(state, {
      kind: "memory", text: "the map has 146 paths", importance: 6, category: "fact", linkConcepts: false,
      provenance: { author: "codex", verified: true, evidence: "counted from the map file" },
    });
    expect(state.store.stampProvenance).toHaveBeenCalledWith("memory:m1", { author: "codex", verified: true, evidence: "counted from the map file" });
  });
  it("stamps nothing when the caller does not know", async () => {
    const state = mockState();
    await commitKnowledge(state, { kind: "memory", text: "an older relay wrote this", importance: 5, category: "fact", linkConcepts: false });
    expect(state.store.stampProvenance).not.toHaveBeenCalled();
  });
  it("a failed stamp does not lose the memory", async () => {
    const state = mockState();
    (state.store.stampProvenance as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("db hiccup"));
    const r = await commitKnowledge(state, {
      kind: "memory", text: "still saved", importance: 5, category: "fact", linkConcepts: false, provenance: { author: "codex" },
    });
    expect(r.id).toBe("memory:m1");
  });
});

describe("record_finding authorship", () => {
  const session = (agent: string, model = "") => ({ sessionId: "s1", agent, agentModel: model }) as unknown as SessionState;

  it("passes the session's host and reports what the row carries", async () => {
    const state = mockState();
    const res = await handleRecordFinding(state, session("codex", "gpt-5.4"), {
      finding_type: "fact", text: "The approved snowman map has 146 paths.", verified: true, evidence: "counted every path in map.txt",
    });
    const arg = (state.store.stampProvenance as ReturnType<typeof vi.fn>).mock.calls[0]![1];
    expect(arg).toEqual({ author: "codex", authorModel: "gpt-5.4", verified: true, evidence: "counted every path in map.txt" });
    const body = JSON.parse(res.content[0]!.text);
    expect(body.author).toBe("codex");
    expect(body.verify_status).toBe("assumed"); // what the row says, not what the caller claimed
  });

  it("a finding with no verified flag is stored as assumed", async () => {
    const state = mockState();
    await handleRecordFinding(state, session("claude-code"), { finding_type: "fact", text: "The beach site earns most on weekends." });
    const arg = (state.store.stampProvenance as ReturnType<typeof vi.fn>).mock.calls[0]![1];
    expect(arg.verified).toBe(false);
  });

  it("a relay that predates 1.0 (no host) saves as before, with no author", async () => {
    const state = mockState();
    const res = await handleRecordFinding(state, session(""), { finding_type: "fact", text: "Saved by an older relay version." });
    expect(state.store.stampProvenance).not.toHaveBeenCalled();
    expect(JSON.parse(res.content[0]!.text).author).toBeNull();
  });
});

describe("SurrealStore.stampProvenance", () => {
  function bare() {
    const s = Object.create(SurrealStore.prototype) as SurrealStore & { queryExec: ReturnType<typeof vi.fn> };
    s.queryExec = vi.fn(async () => undefined);
    return s;
  }
  it("writes only where the row has no author yet (first writer wins)", async () => {
    const s = bare();
    await s.stampProvenance("memory:abc123", { author: "claude-code", authorModel: "claude-fable-5-2", verified: true, evidence: "curl returned 200" });
    const [sql, bind] = s.queryExec.mock.calls[0]!;
    expect(sql).toContain("UPDATE memory:abc123 SET");
    expect(sql).toContain("WHERE author IS NONE");
    expect(sql).toContain("last_verified = time::now()");
    expect(bind).toMatchObject({ author: "claude-code", status: "verified", model: "claude-fable-5-2", evidence: "curl returned 200" });
  });
  it("an unchecked claim is assumed and gets no verified date", async () => {
    const s = bare();
    await s.stampProvenance("memory:abc123", { author: "codex" });
    const [sql, bind] = s.queryExec.mock.calls[0]!;
    expect(bind.status).toBe("assumed");
    expect(sql).not.toContain("last_verified");
  });
  it("does nothing without an author, and refuses a bad record id", async () => {
    const s = bare();
    await s.stampProvenance("memory:abc123", {});
    expect(s.queryExec).not.toHaveBeenCalled();
    await expect(s.stampProvenance("memory:abc; DELETE memory", { author: "codex" })).rejects.toThrow();
  });
});
