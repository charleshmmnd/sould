#!/usr/bin/env node
// Writes a sealed note: a test secret, check phrase or answer key that must never appear in an
// automatic memory briefing. The content comes from a file or is generated here, and is never
// printed, so it does not pass through a remembered conversation.
//   node scripts/seal-note.mjs --class general --label "what it is" --file /path/to/text
//   node scripts/seal-note.mjs --class general --label "check phrase" --phrase   (random phrase, with --before/--after text)
//   node scripts/seal-note.mjs --list            labels only, never the text
//   node scripts/seal-note.mjs --retire sealed_note:abc
import { readFileSync, readdirSync } from "node:fs";
import { randomInt } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";

const arg = (name) => { const i = process.argv.indexOf(name); return i >= 0 ? (process.argv[i + 1] ?? "") : null; };
const cache = process.env.SOULD_PLUGIN_CACHE || join(homedir(), ".claude/plugins/cache/sould-marketplace/sould");
const ver = readdirSync(cache).filter((v) => /^\d+\.\d+\.\d+$/.test(v)).sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).pop();
const { IpcClient } = await import(join(cache, ver, "dist/mcp-client/ipc-client.js"));
const { ensureDaemon } = await import(join(cache, ver, "dist/mcp-client/daemon-spawn.js"));
const log = { info() {}, warn() {}, error: console.error };
const ep = await ensureDaemon({ log });
const ipc = ep.tcpPort !== undefined ? new IpcClient({ socketPath: null, tcpHost: ep.tcpHost, tcpPort: ep.tcpPort, log }) : new IpcClient({ socketPath: ep.socketPath, log });
await ipc.connect(); await ipc.handshake({ pid: process.pid, version: ver, sessionId: `seal-${process.pid}` });
const call = (args) => ipc.call("sealed.note", { args }, 60000);

let out;
if (process.argv.includes("--list")) {
  out = await call({ op: "list" });
  for (const n of out.notes ?? []) console.log(`${n.id}  ${n.active ? "active " : "retired"}  ${n.privacy}  by ${n.author}  ${n.label}`);
  if (out.ok && !(out.notes ?? []).length) console.log("No sealed notes.");
} else if (arg("--retire") !== null) {
  out = await call({ op: "retire", id: arg("--retire") });
  console.log(out.ok ? "Retired. Nobody can read it now." : "Nothing was retired.");
} else {
  const A = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const phrase = () => Array.from({ length: 4 }, () => Array.from({ length: 4 }, () => A[randomInt(A.length)]).join("")).join("-");
  const text = process.argv.includes("--phrase") ? `${arg("--before") ?? ""} ${phrase()} ${arg("--after") ?? ""}`.trim() : readFileSync(arg("--file") ?? "", "utf8");
  out = await call({ op: "write", text, privacy: arg("--class"), label: arg("--label") ?? "", author: process.env.SOULD_AGENT || "claude-code" });
  if (out.ok) console.log(`Sealed as ${out.id} (class ${out.privacy}, ${out.chars} characters). The text is not shown.`);
}
if (!out?.ok) { console.error(`Not done: ${out?.error ?? "the daemon gave no answer"}`); process.exitCode = 1; }
process.exit();
