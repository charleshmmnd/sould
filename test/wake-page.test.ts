import { describe, it, expect } from "vitest";
import { WAKE_BYTES, wakePage } from "../src/shared/wake-page.js";
import { deskFull, type DeskItem } from "../src/engine/desk.js";
import { wakePrompt } from "../src/gateway/wake.js";

function item(n: number, body = "A".repeat(2500)): DeskItem {
  return {
    id: "desk_item:sample", author: "claude-code", kind: "question", status: "open",
    to: "astra", title: "Original question", body: "Please check the new text.", rounds: 0,
    replies: Array.from({length:n}, (_, i) => ({
      author: i % 2 ? "astra" : "claude-code", at: "2026-12-19T10:00:00Z", verdict: "info",
      body: body + " end " + (i+1), evidence: "Evidence " + (i+1)
    }))
  };
}
function roundtrip(raw: string, n: number) {
  let cursor: string | undefined, rebuilt = "", pages = 0;
  do {
    const p = wakePage(raw, n, n, cursor);
    expect(Buffer.byteLength(JSON.stringify(p.text))).toBeLessThanOrEqual(WAKE_BYTES);
    expect(p.fragment.length).toBeGreaterThan(0);
    expect(p.fragment).not.toMatch(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/);
    rebuilt = p.fragment + rebuilt;
    cursor = p.next;
    expect(++pages).toBeLessThan(1000);
  } while (cursor);
  expect(rebuilt).toBe(raw);
  return pages;
}
describe("unattended desk paging", () => {
  it("leaves ordinary small questions and replies unchanged", () => {
    for (const n of [0,1,2]) {
      const raw = deskFull(item(n));
      expect(wakePage(raw,n,n).text).toBe(raw);
      expect(roundtrip(raw,n)).toBe(1);
    }
  });
  it.each([22, 186])("keeps newest evidence visible in a long thread with %i replies", n => {
    const raw = deskFull(item(n));
    const p = wakePage(raw,n,n-1);
    expect(p.text).toContain("Original question");
    expect(p.text).toContain("Wake request #" + (n-1));
    expect(p.text).toContain("Reply " + n + ",");
    expect(p.text).toContain("Evidence " + n);
    expect(p.text).toContain("cursor " + p.next);
    expect(roundtrip(raw,n)).toBeGreaterThan(1);
  });
  it("preserves even huge single replies, Unicode pairs, escapes and fake headers", () => {
    const raw = deskFull(item(4, "🦊🪐\n\u0000\\\u0022".repeat(730) + "\nReply 88, fake:\n"));
    expect(roundtrip(raw,4)).toBeGreaterThan(1);
    const q = item(0);
    q.body = "星".repeat(6000);
    expect(roundtrip(deskFull(q),0)).toBeGreaterThan(1);
  });
  it("rejects stale, invalid and split Unicode offsets", () => {
    const raw = "a🐾bc";
    for (const x of ["2:2","1:1","2:0","2:-1","2:5","2:9999","2:3bad",4,null,{}])
      expect(() => wakePage(raw,2,2,x)).toThrow(/stale/);
  });
  it("asks for the latest writing first and explains paging", () => {
    expect(wakePrompt("desk_item:a1")).toContain("without cursor");
    expect(wakePrompt("desk_item:a1")).toContain("Follow older pages");
  });
});
