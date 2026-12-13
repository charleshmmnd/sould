/**
 * Readings: what local jobs report to the Command Center. The fixtures marked "Astra" are the
 * counterexamples from the design review of 2026-12-13, each of which escaped the first design.
 */

import { describe, it, expect } from "vitest";
import { existsSync, mkdtempSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkReading, readReadings, retireReading, LEDGER, MAX_READINGS, MAX_READING_BYTES } from "../src/engine/readings.js";
import { centerSnapshot, type CenterStore } from "../src/engine/center.js";

const NOW = Date.parse("2026-12-13T21:00:00.000Z");
const ago = (s: number) => new Date(NOW - s * 1000).toISOString();
const base = (over: Record<string, unknown> = {}) => ({ kind: "server", name: "web server", at: ago(10), ok: true, summary: "disk 41 percent used", good_for_s: 300, ...over });
const dirWith = (files: Record<string, unknown>) => {
  const dir = mkdtempSync(join(tmpdir(), "sould-readings-"));
  for (const [f, v] of Object.entries(files)) writeFileSync(join(dir, f), typeof v === "string" ? v : JSON.stringify(v));
  return dir;
};
const row = (v: unknown, file = "web.json") => checkReading(v, file, NOW);
const good = (v: unknown, file = "web.json") => { const r = row(v, file); if (typeof r === "string") throw new Error(r); return r; };
// A store with no database: every database source fails, which the snapshot must survive.
const noDb = { isAvailable: () => false, queryFirst: async () => [], queryExec: async () => {} } as unknown as CenterStore;
const needs = async (dir: string, detail = true) => (await centerSnapshot(noDb, { detail, now: NOW, readingsDir: dir })).needs.filter((n) => n.kind === "reading").map((n) => n.text);

describe("one reading", () => {
  it("is fresh inside its time, stale one second past it", () => {
    expect(good(base({ at: ago(300) })).state).toBe("fresh");
    expect(good(base({ at: ago(301) })).state).toBe("stale");
  });
  it("is a problem when ok is false or it carries a warning", () => {
    expect(good(base({ ok: false })).state).toBe("warn");
    expect(good(base({ warnings: ["swap in use"] })).state).toBe("warn");
  });
  it("Astra: a sample dated one day ahead is refused, not shown as fresh", () => {
    expect(row(base({ at: new Date(NOW + 86400_000).toISOString() }))).toMatch(/future/);
  });
  it("refuses a shape it cannot trust, and says why", () => {
    expect(row(base({ kind: "weather" }))).toMatch(/kind must be/);
    expect(row(base({ good_for_s: 0 }))).toMatch(/good_for_s/);
    expect(row(base({ good_for_s: 86400 * 30 }))).toMatch(/good_for_s/);
    expect(row(base({ ok: "yes" }))).toMatch(/ok must be/);
    expect(row(base({ at: "yesterday" }))).toMatch(/not a time/);
    expect(row(base({ summary: "" }))).toMatch(/summary/);
    expect(row(base(), "Web Server.json")).toMatch(/file name must be/);
    expect(row(base({ id: "other" }))).toMatch(/not its file name/);
    expect(row([1, 2])).toMatch(/not a JSON object/);
  });
  it("renders control characters as spaces: every field is plain text", () => {
    expect(good(base({ summary: "line one\nline\u0007two" })).summary).toBe("line one line two");
  });
  it("a failed latest attempt shows even when the reading itself says ok", () => {
    const r = good(base({ last_attempt: { at: ago(600), ok: false, note: "ssh timed out" } }));
    expect(r.state).toBe("warn");
    expect(r.warnings[0]).toMatch(/latest attempt failed.*ssh timed out.*older success does not cover it/);
  });
});

describe("backup readings", () => {
  const backup = (over: Record<string, unknown> = {}) => base({ kind: "backup", name: "site files", good_for_s: 86400, last_backup: ago(3600), backup_max_age_s: 2 * 86400, restore_max_age_s: 90 * 86400, last_verified_restore: ago(10 * 86400), ...over });
  it("passes only with a recent backup and a recent verified restore", () => {
    expect(good(backup(), "files.json").state).toBe("fresh");
  });
  it("Astra: a fresh report of a 90 day old backup and a 365 day old restore is a warning twice over", () => {
    const r = good(backup({ last_backup: ago(90 * 86400), last_verified_restore: ago(365 * 86400) }), "files.json");
    expect(r.state).toBe("warn");
    expect(r.warnings.join(" | ")).toMatch(/last successful backup is 90 days old; the target for this set is 2 days/);
    expect(r.warnings.join(" | ")).toMatch(/last verified restore is 365 days old; the target for this set is 90 days/);
  });
  it("tells no evidence from a confirmed never", () => {
    const none = good(backup({ last_verified_restore: undefined }), "files.json");
    const never = good(backup({ last_verified_restore: "never" }), "files.json");
    expect(none.warnings[0]).toMatch(/no evidence, which is not the same as a restore that worked/);
    expect(never.warnings[0]).toMatch(/never been restored and checked/);
    expect(none.facts.find((f) => f.label === "last verified restore")?.value).toBe("no evidence reported");
    expect(never.facts.find((f) => f.label === "last verified restore")?.value).toBe("never restored");
  });
  it("needs its targets: a backup with no stated age limit is refused", () => {
    expect(row(backup({ backup_max_age_s: undefined }), "files.json")).toMatch(/backup_max_age_s and restore_max_age_s/);
  });
});

describe("deploy readings", () => {
  const dep = (over: Record<string, unknown> = {}) => base({ kind: "deploy", name: "main site, production", intended: "983ca93", observed: "983ca93", reachable: true, ...over });
  it("match, mismatch and unknown are three answers", () => {
    expect(good(dep(), "site-prod.json").state).toBe("fresh");
    expect(good(dep({ observed: "25c526a" }), "site-prod.json").warnings[0]).toMatch(/target reports 25c526a; 983ca93 was meant to be live/);
    expect(good(dep({ observed: null, observed_reason: "the site carries no build stamp" }), "site-prod.json").warnings[0]).toMatch(/unknown: the site carries no build stamp/);
  });
  it("unknown needs a reason, and reachability is its own fact", () => {
    expect(row(dep({ observed: null }), "site-prod.json")).toMatch(/observed_reason/);
    const r = good(dep({ reachable: false }), "site-prod.json");
    expect(r.warnings).toContain("The target could not be reached.");
    expect(r.facts.find((f) => f.label === "revision")?.value).toBe("match");
  });
  it("the repository head is context and decides nothing", () => {
    const r = good(dep({ head: "ffff000" }), "site-prod.json");
    expect(r.state).toBe("fresh");
  });
});

describe("recording readings", () => {
  const rec = (over: Record<string, unknown> = {}) => base({ kind: "recording", name: "voice recording queue", queued: 0, running: 0, ...over });
  it("idle, running, stalled and failed are told apart", () => {
    expect(good(rec(), "voices.json").facts[0]!.value).toMatch(/^idle/);
    expect(good(rec({ queued: 4, running: 1, last_progress: ago(60), stall_after_s: 900 }), "voices.json").facts[0]!.value).toMatch(/^running: 4 queued, 1 running/);
    const stalled = good(rec({ queued: 4, running: 1, last_progress: ago(3600), stall_after_s: 900 }), "voices.json");
    expect(stalled.state).toBe("warn");
    expect(stalled.facts[0]!.value).toMatch(/^STALLED/);
    expect(good(rec({ failed: 2 }), "voices.json").warnings[0]).toMatch(/2 recording jobs failed/);
  });
  it("running jobs need a progress time", () => {
    expect(row(rec({ running: 1 }), "voices.json")).toMatch(/last_progress/);
  });
});

describe("the folder", () => {
  it("no folder is no readings; an unusable file is shown by name, never skipped", () => {
    expect(readReadings({ dir: join(tmpdir(), "sould-no-such-folder-" + NOW), now: NOW }).rows).toEqual([]);
    const dir = dirWith({ "web.json": base(), "broken.json": "{not json", "big.json": "x".repeat(MAX_READING_BYTES + 1), "odd.json": base({ kind: "weather" }) });
    const r = readReadings({ dir, now: NOW });
    expect(r.rows.map((x) => `${x.file}:${x.state}`).sort()).toEqual(["big.json:unreadable", "broken.json:unreadable", "odd.json:unreadable", "web.json:fresh"]);
    expect(r.rows.find((x) => x.file === "broken.json")!.problem).toBe("it is not valid JSON");
  });
  it("does not follow a link", () => {
    const dir = dirWith({ "web.json": base() });
    const outside = join(mkdtempSync(join(tmpdir(), "sould-outside-")), "secret.json");
    writeFileSync(outside, JSON.stringify(base({ name: "from outside" })));
    symlinkSync(outside, join(dir, "linked.json"));
    const linked = readReadings({ dir, now: NOW }).rows.find((x) => x.file === "linked.json")!;
    expect(linked.state).toBe("unreadable");
    expect(linked.problem).toMatch(/links are not followed/);
  });
  it("says how many files it did not read", () => {
    const files: Record<string, unknown> = {};
    for (let i = 0; i < MAX_READINGS + 3; i++) files[`s${String(i).padStart(2, "0")}.json`] = base();
    expect(readReadings({ dir: dirWith(files), now: NOW }).skipped).toBe(3);
  });
});

describe("enrollment", () => {
  it("Astra: removing a stale reading's file does not clear the alert", async () => {
    const dir = dirWith({ "site-a.json": base({ kind: "deploy", name: "site A", intended: "a1", observed: "a1", reachable: true }), "site-b.json": base({ kind: "deploy", name: "site B", at: ago(301), intended: "b1", observed: "b1", reachable: true }) });
    expect(await needs(dir)).toEqual([expect.stringMatching(/site B reading stopped arriving/)]);
    expect(existsSync(join(dir, LEDGER))).toBe(true);
    unlinkSync(join(dir, "site-b.json"));
    const after = await needs(dir);
    expect(after).toEqual([expect.stringMatching(/site B reading is missing: its file is gone and it was never retired/)]);
    const snap = await centerSnapshot(noDb, { detail: true, now: NOW, readingsDir: dir });
    expect(snap.readings.ok && snap.readings.missing).toBe(1);
  });
  it("one good site does not cover another, and a GPU reading does not stand in for recording jobs", async () => {
    const dir = dirWith({ "gpu.json": base({ kind: "gpu", name: "graphics card" }) });
    const snap = await centerSnapshot(noDb, { detail: true, now: NOW, readingsDir: dir });
    expect(snap.notConnected.join(" | ")).toMatch(/Recording jobs/);
    expect(snap.notConnected.join(" | ")).not.toMatch(/Local GPU/);
  });
  it("a source is retired only on purpose", async () => {
    const dir = dirWith({ "web.json": base() });
    await needs(dir);
    unlinkSync(join(dir, "web.json"));
    expect(await needs(dir)).toHaveLength(1);
    expect(retireReading("web", dir)).toBe(true);
    expect(await needs(dir)).toEqual([]);
    expect(retireReading("web", dir)).toBe(false);
  });
  it("an unusable file does not un-enroll the source it replaced", async () => {
    const dir = dirWith({ "web.json": base() });
    await needs(dir);
    writeFileSync(join(dir, "web.json"), "{broken");
    expect(await needs(dir)).toEqual([expect.stringMatching(/web\.json cannot be used: it is not valid JSON/)]);
    expect(Object.keys(JSON.parse(readFileSync(join(dir, LEDGER), "utf8")))).toEqual(["web"]);
  });
  it("a ledger that cannot be read is said, because a missing source could then go unnoticed", async () => {
    const dir = dirWith({ "web.json": base(), [LEDGER]: "[broken" });
    expect((await needs(dir)).join(" | ")).toMatch(/list of expected sources could not be read/);
  });
});

describe("in the Command Center", () => {
  it("without the owner's session a problem is named but not quoted", async () => {
    const dir = dirWith({ "web.json": base({ ok: false, summary: "disk 97 percent used on the billing volume" }) });
    expect(await needs(dir, false)).toEqual(["The web server reading reports a problem"]);
    expect((await needs(dir, true))[0]).toMatch(/disk 97 percent used on the billing volume/);
    const locked = await centerSnapshot(noDb, { detail: false, now: NOW, readingsDir: dir });
    expect(JSON.stringify(locked.readings)).not.toMatch(/billing/);
  });
  it("nothing connected says so for all five kinds, and readings work with the database down", async () => {
    const snap = await centerSnapshot(noDb, { detail: true, now: NOW, readingsDir: dirWith({}) });
    expect(snap.notConnected).toHaveLength(5);
    expect(snap.readings.ok).toBe(true);
    expect(snap.desk.ok).toBe(false);
  });
});

describe("a recording source that cannot count failures", () => {
  const base = { kind: "recording", name: "voice", ok: true, summary: "idle", good_for_s: 300, at: "2026-12-13T12:00:00Z", queued: 0, running: 0 };
  const now = Date.parse("2026-12-13T12:00:10Z");
  const jobs = (o: object) => { const r = checkReading({ ...base, id: "voice", ...o }, "voice.json", now); return JSON.stringify(r); };
  it("says failures are not measured, and never shows a zero it did not count", () => {
    expect(jobs({})).toContain("failures not measured");
    expect(jobs({})).not.toContain("0 failed");
  });
  it("a counted zero and a counted failure are both shown as counted", () => {
    expect(jobs({ failed: 0 })).toContain("0 failed");
    expect(jobs({ failed: 2 })).toContain("2 recording jobs failed");
  });
});

