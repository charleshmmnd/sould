/**
 * Receiving one file from an agent on an access key (Sould 1.0, switched off unless the gateway
 * is started with SOULD_GATEWAY_FILES=1).
 *
 * ChatGPT can hand a tool a file: the tool lists the input in _meta["openai/fileParams"], and at
 * call time the value is { download_url, file_id, mime_type?, file_name? }. This tool takes one
 * PNG for one named place ("slot") on one desk item and keeps it in a staging folder on this
 * computer. Nothing here publishes, moves or opens the file.
 *
 * What holds it in:
 *   - The switch is off by default, and with it off the tool is not listed and not callable.
 *   - A separate grant, written on this computer, names the key, the desk item and the slots.
 *     The key's own scope is not changed. No grant, no tool.
 *   - The desk item must be open and addressed to the key's agent when the call arrives, and
 *     again just before the file is kept.
 *   - The call is written to the access record before anything is fetched. No record, no fetch.
 *   - The address must be HTTPS on a trusted file host, public, and not a redirect. The address
 *     is never logged or returned: only its host name is.
 *   - The file must be a PNG within the size limit. If the caller gives a SHA-256 it must match.
 *   - The server chooses where the file goes. A slot is never overwritten with different bytes;
 *     the same bytes again get the first receipt back.
 */

import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, existsSync, linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { join } from "node:path";
import { isPrivateAddress } from "./events.js";

export const FILE_TOOL_NAME = "desk_file";
export const FILE_MAX_BYTES = 12 * 1024 * 1024;
export const SLOT_RE = /^[a-z0-9][a-z0-9-]{0,59}$/;
const ITEM_RE = /^desk_item:[A-Za-z0-9_]+$/;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** Hosts a file address may be on. A name matches itself and anything under it. */
export const TRUSTED_FILE_HOSTS: readonly string[] = ["openai.com", "oaiusercontent.com", "chatgpt.com", "oaistatic.com"];

/** The tool as an agent sees it. The file input follows OpenAI's "Define file inputs" rules exactly. */
export function fileTool(): Record<string, unknown> {
  return {
    name: FILE_TOOL_NAME,
    title: "Hand over one picture for a desk item",
    description: "Hand over ONE PNG picture for one named place (slot) on a desk item addressed to you. Only works for the item and slots the owner granted. The picture is kept in a staging folder on the owner's computer; nothing is published. Give the SHA-256 of the file when you know it. Sending the same picture for the same slot again returns the first receipt; a different picture for a filled slot is refused.",
    inputSchema: {
      type: "object",
      $defs: {
        OpenAIFile: {
          type: "object",
          properties: { download_url: { type: "string" }, file_id: { type: "string" }, mime_type: { type: "string" }, file_name: { type: "string" } },
          required: ["download_url", "file_id"],
          additionalProperties: false,
        },
      },
      properties: {
        id: { type: "string", description: "The desk item, such as desk_item:abc123." },
        slot: { type: "string", description: "The named place this picture is for, exactly as the owner granted it, such as ca-lump-01-lump." },
        sha256: { type: "string", description: "Optional. The picture's SHA-256 in hex. If given, the bytes received must match it." },
        file: { $ref: "#/$defs/OpenAIFile" },
      },
      required: ["id", "slot", "file"],
      additionalProperties: false,
    },
    _meta: { "openai/fileParams": ["file"] },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  };
}

export interface FileGrant { key: string; item: string; slots: string[]; grantedAt: number }

/** The grants file beside the keys. Written only from the command line on this computer. */
export class FileGrants {
  readonly file: string;
  /** Every grant and withdrawal, one timed line each, so "when was it withdrawn" has an exact answer. */
  readonly history: string;
  constructor(dir: string) { this.file = join(dir, "file-grants.json"); this.history = join(dir, "file-grants.log"); }
  private note(line: string): void { try { appendFileSync(this.history, `${new Date().toISOString()} ${line}\n`, { mode: 0o600 }); } catch { /* the grants file is the truth; the line is for people */ } }
  list(): FileGrant[] {
    try {
      const raw = JSON.parse(readFileSync(this.file, "utf8")) as unknown;
      if (!Array.isArray(raw)) return [];
      return raw.filter((g): g is FileGrant => !!g && typeof g === "object" && typeof (g as FileGrant).key === "string" && ITEM_RE.test(String((g as FileGrant).item)) && Array.isArray((g as FileGrant).slots))
        .map((g) => ({ key: g.key, item: g.item, slots: g.slots.filter((s) => typeof s === "string" && SLOT_RE.test(s)), grantedAt: Number(g.grantedAt) || 0 }));
    } catch { return []; }
  }
  forKey(key: string | undefined): FileGrant[] { return key ? this.list().filter((g) => g.key === key) : []; }
  allows(key: string | undefined, item: string, slot: string): boolean { return this.forKey(key).some((g) => g.item === item && g.slots.includes(slot)); }
  grant(key: string, item: string, slots: string[]): FileGrant {
    if (!key || !ITEM_RE.test(item)) throw new Error("a grant needs a key name and a desk item id");
    const clean = [...new Set(slots)]; if (clean.length === 0 || clean.some((s) => !SLOT_RE.test(s))) throw new Error("slots are lower case letters, digits and hyphens");
    const g: FileGrant = { key, item, slots: clean, grantedAt: Date.now() };
    const rest = this.list().filter((x) => !(x.key === key && x.item === item));
    mkdirSync(join(this.file, ".."), { recursive: true });
    writeFileSync(this.file, JSON.stringify([...rest, g], null, 1), { mode: 0o600 });
    this.note(`granted ${key} ${item} ${clean.join(",")}`);
    return g;
  }
  revoke(key: string, item?: string): number {
    const all = this.list(), keep = all.filter((x) => !(x.key === key && (!item || x.item === item)));
    if (keep.length !== all.length) writeFileSync(this.file, JSON.stringify(keep, null, 1), { mode: 0o600 });
    for (const g of all) if (!keep.includes(g)) this.note(`withdrawn ${g.key} ${g.item}`);
    return all.length - keep.length;
  }
}

export interface Fetched { status: number; body: Buffer; tooLarge: boolean }
export type FileGet = (url: string, maxBytes: number) => Promise<Fetched>;

export function trustedHost(host: string, trusted: readonly string[] = TRUSTED_FILE_HOSTS): boolean {
  const h = host.toLowerCase().replace(/\.$/, "");
  return trusted.some((t) => h === t || h.endsWith("." + t));
}

/** The real download: HTTPS, a trusted host, every resolved address public, no redirect, a size ceiling. */
export const safeGet: FileGet = async (url, maxBytes) => {
  const u = new URL(url);
  if (u.protocol !== "https:") throw new Error("not https");
  if (u.username || u.password) throw new Error("an address with a sign-in in it is not accepted");
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host)) throw new Error("a bare address is not a trusted file host");
  const addrs = await dnsLookup(host, { all: true });
  if (addrs.length === 0 || addrs.some((a) => isPrivateAddress(a.address))) throw new Error("the file address is not a public address");
  const pick = addrs[0]!;
  return new Promise<Fetched>((resolve, reject) => {
    const req = httpsRequest({
      host, servername: host, port: u.port || 443, path: u.pathname + u.search, method: "GET",
      lookup: (_h: string, o: { all?: boolean } | undefined, cb: (e: Error | null, a: unknown, f?: number) => void) =>
        (o && o.all ? cb(null, [{ address: pick.address, family: pick.family }]) : cb(null, pick.address, pick.family)),
      timeout: 30_000,
    } as never, (res) => {
      const status = res.statusCode ?? 0;
      if (status >= 300 && status < 400) { res.resume(); reject(new Error(`the file host answered with a redirect (${status})`)); return; }
      const chunks: Buffer[] = []; let size = 0, tooLarge = false;
      res.on("data", (c: Buffer) => { size += c.length; if (size > maxBytes) { tooLarge = true; res.destroy(); resolve({ status, body: Buffer.alloc(0), tooLarge: true }); } else chunks.push(c); });
      res.on("end", () => { if (!tooLarge) resolve({ status, body: Buffer.concat(chunks), tooLarge: false }); });
      res.on("error", (e) => { if (!tooLarge) reject(e); });
    });
    req.on("timeout", () => req.destroy(new Error("timed out")));
    req.on("error", reject);
    req.end();
  });
};

/** What the access record says about one hand-over: the attempt before the fetch, then how it ended. */
export type FileOutcome = "attempt" | "kept" | "duplicate" | "not kept" | "refused";

export interface FileDeps {
  /** The gateway's folder: grants live in it, and the staging folder is under it. */
  dir: string;
  grants: FileGrants;
  get: FileGet;
  /** Is this desk item open and addressed to this agent right now? Asked of the daemon. */
  itemOpenFor: (agent: string, scope: unknown, item: string) => Promise<boolean>;
  /** Write the call to the access record. Throws when it could not be written. */
  record: (agent: string, scope: unknown, item: string, slot: string, outcome: FileOutcome) => Promise<void>;
  log?: (m: string) => void;
  trusted?: readonly string[];
  maxBytes?: number;
}

/** A failure named by its kind only. An error's own text can carry the address it failed on, so it is never logged. */
export function failureKind(e: unknown): string {
  const m = String((e as Error)?.message ?? "");
  if (/timed out|timeout/i.test(m)) return "timed out";
  if (/redirect/i.test(m)) return "redirect";
  if (/not a public address|bare address|not https|sign-in/i.test(m)) return "address not allowed";
  const code = (e as { code?: unknown })?.code;
  return typeof code === "string" && /^[A-Z_]{3,30}$/.test(code) ? code : "connection failed";
}

export type FileResult = "kept" | "duplicate" | "refused";
/** Every answer says what happened in a word a caller can check, and a refusal is an error to the caller. */
const say = (t: string, result: FileResult = "refused") => ({ content: [{ type: "text" as const, text: t }], structuredContent: { result }, isError: result === "refused" });
export const FILE_UNRECORDED = "This access key's call could not be recorded, so nothing was fetched or kept. Try again shortly.";

/** Where a slot's file is kept. The caller never chooses or sees this path. */
export function stagedPath(dir: string, item: string, slot: string): string {
  return join(dir, "inbox", item.replace(":", "-"), `${slot}.png`);
}

/** One hand-over, start to finish. Every refusal leaves the staging folder exactly as it was. */
export async function receiveFile(deps: FileDeps, keyName: string | undefined, agent: string, scope: unknown, args: Record<string, unknown>) {
  const item = typeof args.id === "string" ? args.id.trim() : "";
  const slot = typeof args.slot === "string" ? args.slot.trim() : "";
  const want = typeof args.sha256 === "string" ? args.sha256.trim().toLowerCase() : "";
  const file = (args.file && typeof args.file === "object" ? args.file : {}) as Record<string, unknown>;
  const url = typeof file.download_url === "string" ? file.download_url : "";
  const refuse = async (why: string) => {
    try { await deps.record(agent, scope, ITEM_RE.test(item) ? item : "", SLOT_RE.test(slot) ? slot : "", "refused"); } catch { /* the refusal stands either way */ }
    return say(why);
  };
  if (!keyName) return say("This tool works only on an access key.");
  if (!ITEM_RE.test(item) || !SLOT_RE.test(slot)) return refuse('Give "id" (a desk item such as desk_item:abc123) and "slot" (lower case letters, digits and hyphens).');
  if (!deps.grants.allows(keyName, item, slot)) return refuse(`This access key has no grant to hand over a file for ${slot} on ${item}.`);
  if (want && !/^[0-9a-f]{64}$/.test(want)) return refuse('"sha256" must be 64 hex characters.');
  if (!url) return refuse('"file" must be a file handed over by the host, with its download_url.');
  let host = "";
  try { const u = new URL(url); if (u.protocol !== "https:") throw new Error(); host = u.hostname.toLowerCase(); } catch { return refuse("The file address is not an HTTPS address."); }
  if (!trustedHost(host, deps.trusted)) { deps.log?.(`files: refused a file address on the host ${host.slice(0, 80)}`); return refuse("The file address is not on a trusted file host."); }
  if (!(await deps.itemOpenFor(agent, scope, item))) return refuse(`${item} is not an open desk item addressed to you.`);

  // On the record before anything is fetched.
  try { await deps.record(agent, scope, item, slot, "attempt"); } catch { return say(FILE_UNRECORDED); }
  // From here on every way out is written to the record as it ended. A file is kept only after "kept" is written.
  const end = async (t: string, how: "duplicate" | "not kept") => { try { await deps.record(agent, scope, item, slot, how); } catch { /* the attempt is already on the record */ } return say(t, how === "duplicate" ? "duplicate" : "refused"); };

  let got: Fetched;
  try { got = await deps.get(url, deps.maxBytes ?? FILE_MAX_BYTES); }
  catch (e) { deps.log?.(`files: download from ${host} failed (${failureKind(e)})`); return end("The file could not be fetched from the host. Nothing was kept. You can try again.", "not kept"); }
  if (got.tooLarge) return end(`The file is larger than ${(deps.maxBytes ?? FILE_MAX_BYTES)} bytes. Nothing was kept.`, "not kept");
  if (got.status !== 200) return end(`The file host answered ${got.status}. Nothing was kept. You can try again.`, "not kept");
  if (got.body.length < 64 || !got.body.subarray(0, 8).equals(PNG_MAGIC)) return end("The file is not a PNG picture. Nothing was kept.", "not kept");
  const digest = createHash("sha256").update(got.body).digest("hex");
  if (want && want !== digest) return end(`The bytes received do not match the SHA-256 you gave (received ${digest}). Nothing was kept.`, "not kept");

  const dest = stagedPath(deps.dir, item, slot);
  const line = (first: boolean) => `${first ? "Kept" : "Already kept, same picture"}: ${slot} for ${item}, ${got.body.length} bytes, sha256 ${digest}.`;
  const again = () => end(line(false), "duplicate");
  if (existsSync(dest)) {
    const have = createHash("sha256").update(readFileSync(dest)).digest("hex");
    return have === digest ? again() : end(`${slot} on ${item} already holds a different picture (sha256 ${have}). It was not replaced. Ask the owner to clear the slot.`, "not kept");
  }
  // Access is checked again at the moment of keeping: a grant withdrawn or an item closed meanwhile stops it.
  if (!deps.grants.allows(keyName, item, slot) || !(await deps.itemOpenFor(agent, scope, item))) return end("Access was withdrawn while the file was being fetched. Nothing was kept.", "not kept");
  try { await deps.record(agent, scope, item, slot, "kept"); } catch { return say(FILE_UNRECORDED); }
  mkdirSync(join(dest, ".."), { recursive: true, mode: 0o700 });
  const tmp = `${dest}.${randomBytes(6).toString("hex")}.part`;
  try {
    writeFileSync(tmp, got.body, { mode: 0o600, flag: "wx" });
    linkSync(tmp, dest);                         // fails if the slot was filled meanwhile: never an overwrite
  } catch (e) {
    if (existsSync(dest)) {
      const have = createHash("sha256").update(readFileSync(dest)).digest("hex");
      rmSync(tmp, { force: true });
      return have === digest ? again() : end(`${slot} on ${item} already holds a different picture. It was not replaced.`, "not kept");
    }
    rmSync(tmp, { force: true });
    deps.log?.(`files: could not keep ${slot}: ${String((e as Error).message).slice(0, 100)}`);
    return end("The file could not be kept on the owner's computer. Nothing was kept.", "not kept");
  }
  rmSync(tmp, { force: true });
  deps.log?.(`files: kept ${slot} for ${item} on key ${keyName}, ${got.body.length} bytes, from ${host}`);
  return say(line(true), "kept");
}
