#!/usr/bin/env node
/**
 * Write, list or retire a Command Center reading.
 *
 *   node sould-reading.mjs write <id> [file.json]   the reading as JSON, from the file or from standard input
 *   node sould-reading.mjs list                     every reading and its state
 *   node sould-reading.mjs retire <id>              stop expecting this source, and remove its file
 *
 * A reading is what a local job reports about something Sould cannot measure itself:
 *   { "kind": "server" | "gpu" | "recording" | "deploy" | "backup" | "other",
 *     "name": "...", "ok": true, "summary": "one line", "good_for_s": 900,
 *     "facts": [{ "label": "...", "value": "..." }], "warnings": ["..."] }
 * "at" is filled in with the present time when left out. Kinds with fields of their own:
 *   backup:    last_backup, backup_max_age_s, restore_max_age_s, and last_verified_restore
 *              (a time, or "never"; left out means nothing is known)
 *   deploy:    intended, observed (or null with observed_reason), reachable
 *   recording: queued, running, failed, and with running jobs last_progress and stall_after_s
 *   any kind:  last_attempt { at, ok, note }
 *
 * The write is refused, and nothing changes, when the reading does not fit. It is written to a
 * temporary file and renamed, so the page never reads half a file. Exit status: 0 written or
 * done, 1 refused, 2 wrong use.
 */
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const { checkReading, readReadings, readingsDir, retireReading, span } = await import(join(here, "..", "dist", "engine", "readings.js"));

const [cmd, id, file] = process.argv.slice(2);
const dir = readingsDir();

if (cmd === "list") {
  const r = readReadings({ dir });
  if (!r.rows.length) console.log(`No readings in ${dir}.`);
  for (const x of r.rows) console.log(`${x.state.padEnd(10)} ${x.id.padEnd(28)} ${x.kind.padEnd(9)} ${x.at ? `${span(x.ageS)} old` : ""}${x.problem ? `  (${x.problem})` : x.summary ? `  ${x.summary}` : ""}`);
  if (r.ledgerProblem) console.log(r.ledgerProblem);
  process.exit(0);
}

if (cmd === "retire" && id) {
  const was = retireReading(id, dir);
  let removed = false;
  try { unlinkSync(join(dir, `${id}.json`)); removed = true; } catch { /* no file to remove */ }
  console.log(was || removed ? `Retired ${id}: it is no longer expected${removed ? ", and its file is removed" : ""}.` : `${id} was not an expected source and has no file.`);
  process.exit(0);
}

if (cmd !== "write" || !id) {
  console.error("Use: sould-reading.mjs write <id> [file.json] | list | retire <id>");
  process.exit(2);
}

let raw;
try { raw = JSON.parse(readFileSync(file ?? 0, "utf8")); }
catch (e) { console.error(`Refused: the reading is not valid JSON (${e.message}). Nothing was written.`); process.exit(1); }
if (raw && typeof raw === "object" && !Array.isArray(raw) && raw.at === undefined) raw.at = new Date().toISOString();
const row = checkReading(raw, `${id}.json`, Date.now());
if (typeof row === "string") { console.error(`Refused: ${row}. Nothing was written.`); process.exit(1); }

mkdirSync(dir, { recursive: true, mode: 0o700 });
const tmp = join(dir, `.${id}.${process.pid}.tmp`);
writeFileSync(tmp, JSON.stringify(raw, null, 1), { mode: 0o600 });
renameSync(tmp, join(dir, `${id}.json`));
console.log(`Written: ${id} (${row.kind}, ${row.state}${row.warnings.length ? `, ${row.warnings.length} warning${row.warnings.length === 1 ? "" : "s"}` : ""}), good for ${span(row.goodForS)}.`);
