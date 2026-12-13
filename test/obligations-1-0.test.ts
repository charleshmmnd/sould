/**
 * Sould 1.0 obligations and the Command Center: the parts that need no database. The rules
 * that live in write statements are run against a real one by scripts/obligation-probe.mjs.
 */

import { describe, it, expect } from "vitest";
import { mkdtempSync, writeFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  formatObligationContext, obligationLine, unverifiedSince, verifyProblem, UNVERIFIED_ALERT_MS, type Obligation, type ObligationEvent,
} from "../src/engine/obligations.js";
import { actionContent, describe as describeApproval, digestOf, OwnerError } from "../src/engine/owner.js";
import { centerLocal } from "../src/gateway/index.js";
import { centerPage } from "../src/gateway/center-page.js";
import { RESTRICTED_AGENT_TOOLS, SCOPED_KEY_TOOLS } from "../src/engine/access.js";

const DASHES = new RegExp("[" + String.fromCharCode(8211, 8212) + "]");
const ev = (what: ObligationEvent["what"], at: string, extra: Partial<ObligationEvent> = {}): ObligationEvent => ({ what, by: "claude-code", at, event_id: what + at, ...extra });
const ob = (over: Partial<Obligation> = {}): Obligation => ({
  id: "obligation:a1", title: "Fix the price", asked: "Fix the price on the page", asked_by: "astra", recorded_by: "claude-code", owner: "claude-code",
  evidence_required: "The live page shows 19.99", status: "open", history: [ev("opened", "2026-12-01T00:00:00Z")], revision: 1, privacy: "business", ...over,
});
const GOOD = "Checked: curl of the live page example.test/p as a visitor.\nExpected: status 200 and the price 19.99.\nObserved: status 200 and 19.99 once.";

describe("a verification", () => {
  const claimed = ob({ status: "claimed_done", history: [ev("opened", "2026-12-01T00:00:00Z"), ev("claimed", "2026-12-02T00:00:00Z", { note: "Changed the template and published it.", evidence: "curl returned 200 and grep -c 19.99 gave 1", target: "example.test/p" })] });
  it("states what was checked, expected and observed", () => {
    expect(verifyProblem(GOOD, claimed)).toBe("");
    expect(verifyProblem("looks good", claimed)).toMatch(/Checked/);
    expect(verifyProblem("I read all of it and I am confident that the work is right and complete.", claimed)).toMatch(/missing/);
    expect(verifyProblem("Checked: the page example.test/p, in detail, twice over.\nObserved: it was fine and showed the price.", claimed)).toMatch(/Expected:/);
  });
  it("is refused when its three parts say nothing, or it does not name the claim's target", () => {
    expect(verifyProblem("Checked: pending\nExpected: pending\nObserved: pending for now, will do", claimed)).toMatch(/says nothing/);
    expect(verifyProblem("Checked: n/a.\nExpected: the page shows the new price.\nObserved: the page shows the new price.", claimed)).toMatch(/says nothing/);
    expect(verifyProblem("Checked: I fetched a page as a visitor.\nExpected: status 200 and 19.99.\nObserved: status 200 and 19.99.", claimed)).toMatch(/name it: example\.test\/p/);
  });
  it("is refused when it only repeats the claim, also with spaces added", () => {
    expect(verifyProblem("Checked: on example.test/p curl  returned 200 and grep -c 19.99   gave 1 Expected: curl returned 200 and grep -c 19.99 gave 1 Observed: curl returned 200 and grep -c 19.99 gave 1", claimed)).toMatch(/repeats the claim/);
  });
});

describe("the unverified clock", () => {
  it("starts at the first claim and is not restarted by claiming again", () => {
    const o = ob({ status: "claimed_done", history: [ev("opened", "2026-12-01T00:00:00Z"), ev("claimed", "2026-12-02T00:00:00Z"), ev("reopened", "2026-12-03T00:00:00Z"), ev("claimed", "2026-12-06T00:00:00Z")] });
    expect(unverifiedSince(o)).toBe(Date.parse("2026-12-02T00:00:00Z"));
    expect(Date.parse("2026-12-06T00:00:00Z") - unverifiedSince(o)).toBeGreaterThan(UNVERIFIED_ALERT_MS);
  });
  it("starts again only after a verification", () => {
    const o = ob({ status: "claimed_done", history: [ev("opened", "2026-12-01T00:00:00Z"), ev("claimed", "2026-12-02T00:00:00Z"), ev("verified", "2026-12-03T00:00:00Z"), ev("reopened", "2026-12-04T00:00:00Z"), ev("claimed", "2026-12-05T00:00:00Z")] });
    expect(unverifiedSince(o)).toBe(Date.parse("2026-12-05T00:00:00Z"));
    expect(unverifiedSince(ob())).toBe(0);
    expect(unverifiedSince(ob({ status: "verified" }))).toBe(0);
  });
});

describe("what a session is shown at its start", () => {
  it("lists what the agent owes and what it is asked to verify, until verified", () => {
    const mine = ob(), theirs = ob({ id: "obligation:b2", title: "Rebuild the sitemap", owner: "codex", status: "claimed_done", verifier: "claude-code" });
    const text = formatObligationContext("claude-code", [mine, theirs, ob({ id: "obligation:c3", status: "verified" }), ob({ id: "obligation:d4", status: "dropped" })]);
    expect(text).toMatch(/^\[OBLIGATIONS\]/);
    expect(text).toContain("obligation:a1");
    expect(text).toMatch(/obligation:b2.*VERIFY for codex/);
    expect(text).not.toContain("obligation:c3");
    expect(text).not.toContain("obligation:d4");
    expect(formatObligationContext("astra", [mine])).toBe("");
    expect(formatObligationContext("claude-code", [ob({ status: "reopened" })])).toMatch(/REOPENED/);
  });
  it("marks a request reported as Charles's as not confirmed", () => {
    expect(obligationLine(ob({ asked_by: "charles" }))).toMatch(/charles \(reported by claude-code, not confirmed\)/);
  });
});

describe("dropping needs the owner's approval for one revision", () => {
  it("the approval covers the id, the reason and the revision", () => {
    const a = actionContent("drop_obligation", { id: "obligation:a1", reason: "No longer wanted", revision: 2 });
    expect(a).toEqual({ id: "obligation:a1", reason: "No longer wanted", revision: 2 });
    expect(digestOf("drop_obligation", a)).not.toBe(digestOf("drop_obligation", { ...a, revision: 3 }));
    expect(digestOf("drop_obligation", a)).not.toBe(digestOf("drop_obligation", { ...a, reason: "Other reason" }));
    expect(describeApproval("drop_obligation", a)).toMatch(/obligation:a1 as it stands at revision 2/);
    expect(() => actionContent("drop_obligation", { id: "obligation:a1", reason: "x", revision: 2 })).toThrow(OwnerError);
    expect(() => actionContent("drop_obligation", { id: "desk_item:a1", reason: "No longer wanted", revision: 2 })).toThrow(OwnerError);
    expect(() => actionContent("drop_obligation", { id: "obligation:a1", reason: "No longer wanted" })).toThrow(OwnerError);
  });
});

describe("who can reach the obligation tool", () => {
  it("is not offered to an access key or through the gateway", () => {
    expect(SCOPED_KEY_TOOLS.has("obligation")).toBe(false);
    expect(RESTRICTED_AGENT_TOOLS.has("obligation")).toBe(false);
  });
});

describe("the Command Center's own reading", () => {
  it("without the session gives versions and switches, never the record or the not-live list", () => {
    const dir = mkdtempSync(join(tmpdir(), "sould-center-"));
    writeFileSync(join(dir, "wake.log"), "2026-12-13 14:53:21 UTC  switched on\n");
    const file = join(dir, "nl.json"); writeFileSync(file, JSON.stringify([{ what: "A", ships: "B", since: "2026-12-13" }]));
    const env = { SOULD_WAKE: "1", SOULD_NOT_LIVE_FILE: file } as NodeJS.ProcessEnv;
    const anon = centerLocal(dir, false, "1.0.0", env);
    expect(anon).toMatchObject({ daemon: "1.0.0", wakerOn: true, attended: false, waiting: 0 });
    expect(anon.wakeLog).toBeUndefined(); expect(anon.notLive).toBeUndefined();
    const full = centerLocal(dir, true, "1.0.0", env);
    expect(full.notLive).toEqual([{ what: "A", ships: "B", since: "2026-12-13" }]);
    expect((full.wakeLog as string[])[0]).toMatch(/switched on/);
  });
  it("says an attended session is present only while its mark is fresh, and a damaged list is an error, not empty", () => {
    const dir = mkdtempSync(join(tmpdir(), "sould-center-"));
    const mark = join(dir, "claude-present"); writeFileSync(mark, "");
    const now = Date.now();
    expect(centerLocal(dir, false, "x", {}, now).attended).toBe(true);
    utimesSync(mark, (now - 300_000) / 1000, (now - 300_000) / 1000);
    expect(centerLocal(dir, false, "x", {}, now).attended).toBe(false);
    const file = join(dir, "nl.json"); writeFileSync(file, "{not json");
    expect(centerLocal(dir, true, "x", { SOULD_NOT_LIVE_FILE: file } as NodeJS.ProcessEnv).notLive).toHaveProperty("error");
    expect(centerLocal(dir, true, "x", { SOULD_NOT_LIVE_FILE: join(dir, "none.json") } as NodeJS.ProcessEnv).notLive).toBeNull();
  });
  it("the page draws with text only and loads nothing from elsewhere", () => {
    const html = centerPage();
    expect(html).not.toMatch(/innerHTML|document\.write|https?:\/\//);
    expect(DASHES.test(html)).toBe(false);
    expect(html).toContain("Needs you");
  });
});
