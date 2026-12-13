/**
 * Readings (Sould 1.0): how the Command Center learns about things Sould cannot measure itself.
 *
 * A server, a GPU job, a deploy, a backup: Sould has no way to know a stranger's machines, so
 * it does not guess. Any local job (a timer, a cron line, a deploy script) writes one small
 * JSON file into ~/.sould/readings/. The Command Center shows what the file says and, above
 * all, how old it is.
 *
 * What this file guarantees:
 *   - A reading that stopped arriving is never shown as healthy. Past its own good_for_s it is
 *     stale, and the owner is told the collector went quiet.
 *   - A file that cannot be read or does not fit the shape is shown as unreadable, by name.
 *     It is never skipped in silence.
 *   - A backup with no verified restore is a warning, in those words, not a pass.
 *   - Nothing here writes, deletes or runs anything. Files only, on this machine only.
 */
import { lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
export const READING_KINDS = ["server", "gpu", "recording", "deploy", "backup", "other"];
export const MAX_READING_BYTES = 16 * 1024;
export const MAX_READINGS = 24;
export const MAX_FACTS = 12;
/** A reading may ask to be trusted for at most a week, and for no less than a minute. */
export const MIN_GOOD_FOR_S = 60;
export const MAX_GOOD_FOR_S = 7 * 24 * 3600;
/** Sources seen once stay expected until retired on purpose. Kept beside the readings. */
export const LEDGER = ".enrolled.json";
const ID_RE = /^[a-z0-9][a-z0-9._-]{0,59}$/;
export function readingsDir() {
    return process.env.SOULD_READINGS_DIR || join(process.env.SOULD_HOME || join(homedir(), ".sould"), "readings");
}
const text = (v, max) => String(v ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, max);
/** Check one parsed reading. Returns the row, or the reason it cannot be used. */
export function checkReading(raw, file, now) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw))
        return "it is not a JSON object";
    const r = raw;
    const kind = String(r.kind ?? "");
    if (!READING_KINDS.includes(kind))
        return `kind must be one of ${READING_KINDS.join(", ")}`;
    const id = file.replace(/\.json$/, "");
    if (!ID_RE.test(id))
        return "the file name must be the source's id: lower case letters, digits, dot, dash or underscore";
    if (r.id !== undefined && String(r.id) !== id)
        return `its id (${text(r.id, 60)}) is not its file name, so two files could claim one source`;
    const name = text(r.name, 60);
    if (!name)
        return "it has no name";
    const atMs = Date.parse(String(r.at ?? ""));
    if (!Number.isFinite(atMs))
        return "at is not a time";
    if (atMs > now + 5 * 60_000)
        return "at is in the future";
    const goodForS = Number(r.good_for_s);
    if (!Number.isFinite(goodForS) || goodForS < MIN_GOOD_FOR_S || goodForS > MAX_GOOD_FOR_S)
        return `good_for_s must be a number of seconds from ${MIN_GOOD_FOR_S} to ${MAX_GOOD_FOR_S}`;
    if (typeof r.ok !== "boolean")
        return "ok must be true or false";
    const summary = text(r.summary, 200);
    if (!summary)
        return "it has no summary";
    if (r.facts !== undefined && !Array.isArray(r.facts))
        return "facts must be a list";
    if (r.warnings !== undefined && !Array.isArray(r.warnings))
        return "warnings must be a list";
    const facts = [];
    for (const f of r.facts ?? []) {
        if (!f || typeof f !== "object")
            return "a fact is not a label and value pair";
        const label = text(f.label, 60), value = text(f.value, 160);
        if (!label || !value)
            return "a fact is missing its label or its value";
        facts.push({ label, value });
    }
    if (facts.length > MAX_FACTS)
        return `more than ${MAX_FACTS} facts`;
    const warnings = (r.warnings ?? []).map((w) => text(w, 200)).filter(Boolean).slice(0, 8);
    const when = (v) => { const t = Date.parse(String(v ?? "")); return Number.isFinite(t) && t <= now + 5 * 60_000 ? t : null; };
    const secs = (v) => { const n = Number(v); return Number.isFinite(n) && n >= MIN_GOOD_FOR_S && n <= 400 * 24 * 3600 ? n : null; };
    const count = (v) => { const n = Number(v); return Number.isInteger(n) && n >= 0 && n < 1e6 ? n : null; };
    const extra = [];
    // The newest attempt counts even when an older one succeeded.
    if (r.last_attempt !== undefined) {
        const a = r.last_attempt;
        const t = a && typeof a === "object" ? when(a.at) : null;
        if (!a || t === null || typeof a.ok !== "boolean")
            return "last_attempt needs at (a time) and ok (true or false)";
        extra.push({ label: "latest attempt", value: `${a.ok ? "succeeded" : "FAILED"} ${new Date(t).toISOString()}${a.note ? `: ${text(a.note, 100)}` : ""}` });
        if (!a.ok)
            warnings.unshift(`The latest attempt failed (${span((now - t) / 1000)} ago)${a.note ? `: ${text(a.note, 120)}` : ""}. An older success does not cover it.`);
    }
    if (kind === "backup") {
        // A backup is only as good as its last restore. Each is aged against its own target, whatever the report's own age.
        const b = when(r.last_backup), bMax = secs(r.backup_max_age_s), vMax = secs(r.restore_max_age_s);
        if (b === null)
            return "a backup reading needs last_backup (a time, not in the future)";
        if (bMax === null || vMax === null)
            return "a backup reading needs backup_max_age_s and restore_max_age_s: how old each may get";
        extra.push({ label: "last successful backup", value: `${new Date(b).toISOString()} (${span((now - b) / 1000)} ago, target ${span(bMax)})` });
        if ((now - b) / 1000 > bMax)
            warnings.unshift(`The last successful backup is ${span((now - b) / 1000)} old; the target for this set is ${span(bMax)}.`);
        const v = r.last_verified_restore;
        if (v === undefined || v === null || v === "") {
            extra.push({ label: "last verified restore", value: "no evidence reported" });
            warnings.unshift("This reading says nothing about a verified restore. That is no evidence, which is not the same as a restore that worked.");
        }
        else if (v === "never") {
            extra.push({ label: "last verified restore", value: "never restored" });
            warnings.unshift("This backup set has never been restored and checked. Until one restore is verified it is a copy, not a backup.");
        }
        else {
            const vm = when(v);
            if (vm === null)
                return 'last_verified_restore must be a time, or the word "never", or left out when nothing is known';
            extra.push({ label: "last verified restore", value: `${new Date(vm).toISOString()} (${span((now - vm) / 1000)} ago, target ${span(vMax)})` });
            if ((now - vm) / 1000 > vMax)
                warnings.unshift(`The last verified restore is ${span((now - vm) / 1000)} old; the target for this set is ${span(vMax)}.`);
        }
    }
    if (kind === "deploy") {
        // What was meant to be live against what the target itself reports. Reachability is its own fact. No guessing from commit times.
        const intended = text(r.intended, 80);
        if (!intended)
            return "a deploy reading needs intended: the revision meant to be live on this target";
        if (typeof r.reachable !== "boolean")
            return "a deploy reading needs reachable: true or false";
        const observed = r.observed === null || r.observed === undefined ? "" : text(r.observed, 80);
        const why = text(r.observed_reason, 120);
        if (!observed && !why)
            return "a deploy reading with no observed build id needs observed_reason: why it is unknown";
        const verdict = !observed ? "unknown" : observed === intended ? "match" : "MISMATCH";
        extra.push({ label: "intended", value: intended }, { label: "observed on the target", value: observed || `unknown (${why})` }, { label: "revision", value: verdict }, { label: "reachable", value: r.reachable ? "yes" : "NO" });
        if (r.head !== undefined)
            extra.push({ label: "repository head (context only)", value: text(r.head, 80) });
        if (verdict === "MISMATCH")
            warnings.unshift(`The target reports ${observed}; ${intended} was meant to be live.`);
        if (verdict === "unknown")
            warnings.unshift(`What is live is unknown: ${why}.`);
        if (!r.reachable)
            warnings.unshift("The target could not be reached.");
    }
    if (kind === "recording") {
        // Idle, working, stalled and failed are four different things.
        // A source that cannot count failures leaves `failed` out. That is "not measured", never 0:
        // a made-up 0 reads the same for no failures and for a failure nobody logged (Astra, 2026-12-13).
        const measured = r.failed !== undefined && r.failed !== null;
        const q = count(r.queued), run = count(r.running), failed = measured ? count(r.failed) : 0;
        if (q === null || run === null || failed === null)
            return "a recording reading needs queued and running (whole numbers), and failed if any";
        let state = q === 0 && run === 0 ? "idle" : run > 0 ? "running" : "queued, none running";
        if (run > 0) {
            const p = when(r.last_progress), stall = secs(r.stall_after_s);
            if (p === null || stall === null)
                return "a recording reading with running jobs needs last_progress (a time) and stall_after_s";
            extra.push({ label: "last progress", value: `${new Date(p).toISOString()} (${span((now - p) / 1000)} ago)` });
            if ((now - p) / 1000 > stall) {
                state = "STALLED";
                warnings.unshift(`${run} ${run === 1 ? "job is" : "jobs are"} running and nothing has progressed for ${span((now - p) / 1000)} (a stall after ${span(stall)}).`);
            }
        }
        extra.unshift({ label: "jobs", value: `${state}: ${q} queued, ${run} running, ${measured ? `${failed} failed` : "failures not measured"}` });
        if (failed > 0)
            warnings.unshift(`${failed} recording ${failed === 1 ? "job" : "jobs"} failed.`);
    }
    facts.unshift(...extra);
    const ageS = Math.max(0, Math.round((now - atMs) / 1000));
    const ok = r.ok === true;
    const state = ageS > goodForS ? "stale" : !ok || warnings.length ? "warn" : "fresh";
    return { file, id, name, kind: kind, state, at: new Date(atMs).toISOString(), ageS, goodForS, ok, summary, facts, warnings };
}
const unreadable = (file, problem, now, mtimeMs) => ({
    file, id: file.replace(/\.json$/, ""), name: file.replace(/\.json$/, ""), kind: "other", state: "unreadable",
    at: mtimeMs ? new Date(mtimeMs).toISOString() : "", ageS: mtimeMs ? Math.max(0, Math.round((now - mtimeMs) / 1000)) : 0,
    goodForS: 0, ok: false, summary: "", facts: [], warnings: [], problem,
});
/** Read every reading in the folder. A missing folder is simply no readings. */
export function readReadings(opts = {}) {
    const dir = opts.dir ?? readingsDir();
    const now = opts.now ?? Date.now();
    let names;
    try {
        names = readdirSync(dir).filter((n) => n.endsWith(".json") && !n.startsWith(".")).sort();
    }
    catch (e) {
        if (e.code === "ENOENT")
            return { dir, rows: [], skipped: 0 };
        throw new Error(`the readings folder could not be read: ${e.message}`);
    }
    const rows = [];
    for (const file of names.slice(0, MAX_READINGS)) {
        const path = join(dir, file);
        let mtimeMs;
        try {
            const st = lstatSync(path); // a link is not followed: a reading is a plain file in this folder
            mtimeMs = st.mtimeMs;
            if (!st.isFile()) {
                rows.push(unreadable(file, "it is not a plain file (links are not followed)", now, mtimeMs));
                continue;
            }
            if (st.size > MAX_READING_BYTES) {
                rows.push(unreadable(file, `it is larger than ${MAX_READING_BYTES / 1024} KB`, now, mtimeMs));
                continue;
            }
            let parsed;
            try {
                parsed = JSON.parse(readFileSync(path, "utf8"));
            }
            catch {
                rows.push(unreadable(file, "it is not valid JSON", now, mtimeMs));
                continue;
            }
            const row = checkReading(parsed, file, now);
            rows.push(typeof row === "string" ? unreadable(file, row, now, mtimeMs) : row);
        }
        catch (e) {
            rows.push(unreadable(file, `it could not be opened: ${e.message.slice(0, 100)}`, now, mtimeMs));
        }
    }
    // Enrollment: a source seen once stays expected. A file that disappears is a missing source, not a clean page.
    let ledger = {};
    let ledgerProblem;
    try {
        ledger = JSON.parse(readFileSync(join(dir, LEDGER), "utf8"));
        if (!ledger || typeof ledger !== "object" || Array.isArray(ledger))
            throw new Error("it is not an object");
    }
    catch (e) {
        if (e.code !== "ENOENT") {
            ledgerProblem = `the list of expected sources could not be read: ${e.message.slice(0, 100)}`;
            ledger = {};
        }
    }
    const stamp = new Date(now).toISOString();
    let changed = false;
    const present = new Set(names.map((n) => n.replace(/\.json$/, "")));
    for (const r of rows) {
        if (r.state === "unreadable")
            continue; // an unusable file enrolls nothing, and does not un-enroll what was there
        const old = ledger[r.id];
        if (!old || old.kind !== r.kind || old.name !== r.name) {
            ledger[r.id] = { kind: r.kind, name: r.name, first: old?.first ?? stamp, last: r.at };
            changed = true;
        }
        else if (old.last !== r.at) {
            old.last = r.at;
            changed = true;
        }
    }
    for (const [id, e] of Object.entries(ledger)) {
        if (present.has(id))
            continue;
        const lastMs = Date.parse(e.last);
        rows.push({ file: `${id}.json`, id, name: text(e.name, 60) || id, kind: READING_KINDS.includes(e.kind) ? e.kind : "other", state: "missing", at: Number.isFinite(lastMs) ? e.last : "", ageS: Number.isFinite(lastMs) ? Math.max(0, Math.round((now - lastMs) / 1000)) : 0, goodForS: 0, ok: false, summary: "", facts: [], warnings: [], problem: "its file is gone and it was never retired" });
    }
    if (opts.enroll && changed && !ledgerProblem) {
        try {
            mkdirSync(dir, { recursive: true });
            const tmp = join(dir, `.enrolled.${process.pid}.tmp`);
            writeFileSync(tmp, JSON.stringify(ledger, null, 1), { mode: 0o600 });
            renameSync(tmp, join(dir, LEDGER));
        }
        catch (e) {
            ledgerProblem = `the list of expected sources could not be written: ${e.message.slice(0, 100)}`;
        }
    }
    return { dir, rows, skipped: Math.max(0, names.length - MAX_READINGS), ...(ledgerProblem ? { ledgerProblem } : {}) };
}
/** Retire a source on purpose: it stops being expected. Its file, if any, is left for the caller to remove. */
export function retireReading(id, dir = readingsDir()) {
    const path = join(dir, LEDGER);
    let ledger;
    try {
        ledger = JSON.parse(readFileSync(path, "utf8"));
    }
    catch {
        return false;
    }
    if (!ledger[id])
        return false;
    delete ledger[id];
    const tmp = join(dir, `.enrolled.${process.pid}.tmp`);
    writeFileSync(tmp, JSON.stringify(ledger, null, 1), { mode: 0o600 });
    renameSync(tmp, path);
    return true;
}
/** A length of time in the words the page uses. */
export function span(seconds) {
    if (seconds < 90)
        return `${Math.round(seconds)} seconds`;
    if (seconds < 90 * 60)
        return `${Math.round(seconds / 60)} minutes`;
    if (seconds < 36 * 3600)
        return `${Math.round(seconds / 3600)} hours`;
    return `${Math.round(seconds / 86400)} days`;
}
