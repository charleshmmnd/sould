/**
 * Sould 1.0, the file hand-over tool (desk_file). Each test is a way a file could arrive that
 * the owner did not allow, or a way the staging folder could be changed by a refused call.
 */

import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, rmSync, readFileSync, existsSync, readdirSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import type { Server as HttpServer } from "node:http";
import { GatewayAuth } from "../src/gateway/auth.js";
import { buildApp, makeEventHub, makeFileDeps, type DaemonCall } from "../src/gateway/index.js";
import { FILE_TOOL_NAME, FILE_UNRECORDED, FileGrants, fileTool, safeGet, stagedPath, trustedHost, type Fetched } from "../src/gateway/files.js";
import { keyEvents } from "../src/engine/key-events.js";

const ITEM = "desk_item:art1", OTHER = "desk_item:other9", SLOT = "ca-lump-01-lump";
/** A tiny real PNG (1 by 1, one transparent pixel), padded so it is over the smallest size taken. */
const PNG = Buffer.concat([Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6300010000000500010d0a2db40000000049454e44ae426082", "hex"), Buffer.alloc(16)]);
const SHA = createHash("sha256").update(PNG).digest("hex");
const PNG2 = Buffer.concat([PNG, Buffer.from("x")]);
const URL_OK = "https://files.oaiusercontent.com/file-abc?sig=SECRETSIG";

let server: HttpServer, base: string, auth: GatewayAuth, dir: string;
let calls: Array<{ method: string; params: Record<string, unknown> }>, fetched: string[], answer: (u: string) => Fetched | Promise<Fetched>, open: string[], recordWorks: boolean, logs: string[];
const start = async (on: boolean, grant = true) => {
  dir = mkdtempSync(join(tmpdir(), "sould-files-")); calls = []; fetched = []; open = [ITEM]; recordWorks = true; logs = [];
  answer = () => ({ status: 200, body: PNG, tooLarge: false });
  auth = new GatewayAuth(dir);
  auth.issueKey("astra-desk", "astra", { memories: [], desk: [], standing: true }, "owner_approval:a1");
  auth.issueKey("other-key", "astra", { memories: [], desk: [], standing: true }, "owner_approval:a2");
  if (grant) new FileGrants(dir).grant("astra-desk", ITEM, [SLOT, "ca-lump-02-tail"]);
  const call = (async (method: string, params: Record<string, unknown>) => {
    calls.push({ method, params });
    if (method === "key.events" && params.op === "feed") return { ok: true, items: open.map((id) => ({ id })) };
    if (method === "key.events" && params.op === "file") return recordWorks ? { ok: true } : { ok: false, error: "down" };
    if (method === "key.refused") return { ok: true };
    return { content: [{ type: "text", text: "from the daemon" }], recorded: true };
  }) as unknown as DaemonCall;
  const events = makeEventHub(dir, auth, call, async () => ({ status: 200, body: "" }));
  const files = on ? { ...makeFileDeps(dir, call, async (u) => { fetched.push(u); return answer(u); }), log: (m: string) => { logs.push(m); } } : undefined;
  const app = buildApp({ auth, call, issuer: new URL("http://127.0.0.1"), port: 0, events, files });
  await new Promise<void>((r) => { server = app.listen(0, "127.0.0.1", () => r()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};
afterEach(async () => { await new Promise((r) => server.close(r)); rmSync(dir, { recursive: true, force: true }); });

const rpc = async (key: string, method: string, params: unknown = {}) => {
  const r = await fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: readFileSync(auth.bearerFile(key), "utf8") }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  return (await r.json()) as { result?: { tools?: Array<{ name: string }>; content?: Array<{ text: string }> }; error?: { message: string } };
};
const tools = async (key: string) => ((await rpc(key, "tools/list")).result!.tools ?? []).map((t) => t.name);
type Full = { content: Array<{ text: string }>; isError?: boolean; structuredContent?: { result?: string } };
const handFull = async (key: string, args: Record<string, unknown>) => (await rpc(key, "tools/call", { name: FILE_TOOL_NAME, arguments: { id: ITEM, slot: SLOT, file: { download_url: URL_OK, file_id: "file_1" }, ...args } })).result as unknown as Full;
const hand = async (key: string, args: Record<string, unknown>) => (await handFull(key, args)).content[0]!.text;
const staged = () => { const d = join(dir, "inbox"); return existsSync(d) ? readdirSync(d, { recursive: true }).map(String).filter((f) => f.endsWith(".png") || f.endsWith(".part")) : []; };
const records = () => calls.filter((c) => c.method === "key.events" && c.params.op === "file").map((c) => `${c.params.outcome} ${c.params.item} ${c.params.slot}`);

describe("the tool's shape follows OpenAI's file input rules", () => {
  it("lists the file input, declares all four properties and requires only the two", async () => {
    await start(true);
    const t = fileTool() as { _meta: Record<string, unknown>; inputSchema: { $defs: { OpenAIFile: { properties: object; required: string[]; additionalProperties: boolean } }; properties: { file: object }; required: string[] } };
    expect(t._meta["openai/fileParams"]).toEqual(["file"]);
    expect(Object.keys(t.inputSchema.$defs.OpenAIFile.properties).sort()).toEqual(["download_url", "file_id", "file_name", "mime_type"]);
    expect(t.inputSchema.$defs.OpenAIFile.required).toEqual(["download_url", "file_id"]);
    expect(t.inputSchema.properties.file).toEqual({ $ref: "#/$defs/OpenAIFile" });
  });
});

describe("switched off, or without a grant, the tool does not exist", () => {
  it("off: not listed, and a call is refused and recorded as a refusal, nothing fetched", async () => {
    await start(false);
    expect(await tools("astra-desk")).not.toContain(FILE_TOOL_NAME);
    expect(await hand("astra-desk", {})).toMatch(/does not include the desk_file tool/);
    expect(calls.some((c) => c.method === "key.refused")).toBe(true);
    expect(fetched).toEqual([]); expect(staged()).toEqual([]);
  });
  it("on, but this key holds no grant: not listed, call refused, nothing fetched", async () => {
    await start(true);
    expect(await tools("other-key")).not.toContain(FILE_TOOL_NAME);
    expect(await hand("other-key", {})).toMatch(/does not include the desk_file tool/);
    expect(fetched).toEqual([]); expect(staged()).toEqual([]);
  });
  it("on, with a grant: listed for that key only, beside the two it already had", async () => {
    await start(true);
    expect((await tools("astra-desk")).sort()).toEqual([FILE_TOOL_NAME, "desk", "recall"].sort());
  });
});

describe("a granted hand-over", () => {
  it("keeps the picture where the server chooses, records it first, and gives a receipt with no address in it", async () => {
    await start(true);
    const out = await hand("astra-desk", { sha256: SHA });
    expect(out).toBe(`Kept: ${SLOT} for ${ITEM}, ${PNG.length} bytes, sha256 ${SHA}.`);
    expect(readFileSync(stagedPath(dir, ITEM, SLOT)).equals(PNG)).toBe(true);
    expect(staged()).toHaveLength(1);
    expect(records()).toEqual([`attempt ${ITEM} ${SLOT}`, `kept ${ITEM} ${SLOT}`]);
    expect(out + logs.join(" ") + JSON.stringify(calls)).not.toMatch(/SECRETSIG|file-abc/);
    expect(logs.join(" ")).toMatch(/from files\.oaiusercontent\.com/);
  });
  it("the same picture again gets the first receipt and changes nothing; a different one is refused and not written", async () => {
    await start(true);
    await hand("astra-desk", {});
    expect(await hand("astra-desk", {})).toMatch(/^Already kept, same picture/);
    answer = () => ({ status: 200, body: PNG2, tooLarge: false });
    expect(await hand("astra-desk", {})).toMatch(/already holds a different picture.*not replaced/);
    expect(readFileSync(stagedPath(dir, ITEM, SLOT)).equals(PNG)).toBe(true);
    expect(staged()).toHaveLength(1);
  });
});

describe("a caller can tell what happened without reading the sentence", () => {
  it("kept and duplicate are not errors and say so in a word; every refusal is an error and says refused", async () => {
    await start(true);
    const first = await handFull("astra-desk", {});
    expect([first.isError, first.structuredContent?.result]).toEqual([false, "kept"]);
    const again = await handFull("astra-desk", {});
    expect([again.isError, again.structuredContent?.result]).toEqual([false, "duplicate"]);
    answer = () => ({ status: 200, body: PNG2, tooLarge: false });
    const different = await handFull("astra-desk", {});
    const otherSlot = await handFull("astra-desk", { slot: "other-picture" });
    answer = () => ({ status: 200, body: PNG, tooLarge: false });
    const wrongDigest = await handFull("astra-desk", { slot: "ca-lump-02-tail", sha256: "0".repeat(64) });
    recordWorks = false;
    const unrecorded = await handFull("astra-desk", { slot: "ca-lump-02-tail" });
    for (const r of [different, otherSlot, wrongDigest, unrecorded]) expect([r.isError, r.structuredContent?.result]).toEqual([true, "refused"]);
    const noGrant = await handFull("other-key", {});
    expect(noGrant.isError).toBe(true);
  });
  it("the record says how each hand-over ended, and only kept means a file was stored", async () => {
    await start(true);
    await hand("astra-desk", {}); await hand("astra-desk", {});
    answer = () => ({ status: 200, body: PNG2, tooLarge: false });
    await hand("astra-desk", {});
    await hand("astra-desk", { slot: "other-picture" });
    const t = `${ITEM} ${SLOT}`;
    expect(records()).toEqual([`attempt ${t}`, `kept ${t}`, `attempt ${t}`, `duplicate ${t}`, `attempt ${t}`, `not kept ${t}`, `refused ${ITEM} other-picture`]);
    expect(records().filter((r) => r.startsWith("kept"))).toHaveLength(staged().length);
  });
  it("if the kept line cannot be written, the file is not kept", async () => {
    await start(true);
    answer = () => { recordWorks = false; return { status: 200, body: PNG, tooLarge: false }; };
    const r = await handFull("astra-desk", {});
    expect(r.content[0]!.text).toBe(FILE_UNRECORDED); expect(r.isError).toBe(true);
    expect(staged()).toEqual([]);
  });
});

describe("every refusal leaves the staging folder untouched", () => {
  const cases: Array<[string, Record<string, unknown>, RegExp, boolean]> = [
    ["a slot that was not granted", { slot: "ca-lump-99-other" }, /no grant/, false],
    ["an item that was not granted", { id: OTHER }, /no grant/, false],
    ["a path as the slot", { slot: "../../etc/x" }, /Give "id"/, false],
    ["a local path instead of a file", { file: { download_url: "/etc/passwd", file_id: "f" } }, /not an HTTPS address/, false],
    ["plain http", { file: { download_url: "http://files.oaiusercontent.com/a", file_id: "f" } }, /not an HTTPS address/, false],
    ["an untrusted host", { file: { download_url: "https://evil.example/a.png", file_id: "f" } }, /not on a trusted file host/, false],
    ["a look-alike host", { file: { download_url: "https://oaiusercontent.com.evil.example/a.png", file_id: "f" } }, /not on a trusted file host/, false],
    ["a bad digest shape", { sha256: "abc" }, /64 hex/, false],
    ["no file at all", { file: {} }, /download_url/, false],
  ];
  for (const [name, args, msg] of cases) it(`${name}: refused before any fetch, recorded as refused`, async () => {
    await start(true);
    expect(await hand("astra-desk", args)).toMatch(msg);
    expect(fetched).toEqual([]); expect(staged()).toEqual([]);
    expect(records().every((r) => r.startsWith("refused"))).toBe(true); expect(records()).toHaveLength(1);
  });
  it("a closed or unaddressed desk item: refused before any fetch", async () => {
    await start(true); open = [];
    expect(await hand("astra-desk", {})).toMatch(/not an open desk item addressed to you/);
    expect(fetched).toEqual([]); expect(staged()).toEqual([]);
  });
  it("the record cannot be written: nothing is fetched or kept", async () => {
    await start(true); recordWorks = false;
    expect(await hand("astra-desk", {})).toBe(FILE_UNRECORDED);
    expect(fetched).toEqual([]); expect(staged()).toEqual([]);
  });
  it("wrong bytes for the digest given, not a PNG, too large, a failed transfer, a bad status: fetched but never kept", async () => {
    await start(true);
    expect(await hand("astra-desk", { sha256: "0".repeat(64) })).toMatch(/do not match the SHA-256/);
    answer = () => ({ status: 200, body: Buffer.from("<html>" + "x".repeat(100)), tooLarge: false });
    expect(await hand("astra-desk", {})).toMatch(/not a PNG/);
    answer = () => ({ status: 200, body: Buffer.alloc(0), tooLarge: true });
    expect(await hand("astra-desk", {})).toMatch(/larger than/);
    answer = () => { throw new Error("socket hang up https://files.oaiusercontent.com/file-abc?sig=SECRETSIG"); };
    expect(await hand("astra-desk", {})).toMatch(/could not be fetched/);
    expect(logs.join(" ")).toMatch(/download from files\.oaiusercontent\.com failed \(connection failed\)/);
    expect(logs.join(" ")).not.toMatch(/SECRETSIG|file-abc|https:/);
    answer = () => ({ status: 403, body: Buffer.alloc(0), tooLarge: false });
    expect(await hand("astra-desk", {})).toMatch(/answered 403/);
    expect(fetched).toHaveLength(5); expect(staged()).toEqual([]);
  });
  it("the grant is withdrawn, or the item closed, while the file is being fetched: not kept", async () => {
    await start(true);
    answer = () => { new FileGrants(dir).revoke("astra-desk"); return { status: 200, body: PNG, tooLarge: false }; };
    expect(await hand("astra-desk", {})).toMatch(/withdrawn while the file was being fetched/);
    expect(staged()).toEqual([]);
    new FileGrants(dir).grant("astra-desk", ITEM, [SLOT]);
    answer = () => { open = []; return { status: 200, body: PNG, tooLarge: false }; };
    expect(await hand("astra-desk", {})).toMatch(/withdrawn while the file was being fetched/);
    expect(staged()).toEqual([]);
  });
  it("a revoked key cannot call at all", async () => {
    await start(true);
    const bearer = readFileSync(auth.bearerFile("astra-desk"), "utf8");
    new GatewayAuth(dir).revokeKey("astra-desk");
    const r = await fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json", authorization: bearer }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: FILE_TOOL_NAME, arguments: {} } }) });
    expect(r.status).toBe(401); expect(fetched).toEqual([]);
  });
});

describe("the pieces", () => {
  it("trusted hosts match a name and what is under it, nothing that merely contains it", () => {
    expect(trustedHost("files.oaiusercontent.com")).toBe(true);
    expect(trustedHost("oaiusercontent.com")).toBe(true);
    expect(trustedHost("oaiusercontent.com.evil.example")).toBe(false);
    expect(trustedHost("notoaiusercontent.com")).toBe(false);
  });
  it("the real download refuses http, a bare address, a sign-in in the address, and private names, before connecting", async () => {
    await start(true);
    await expect(safeGet("http://files.oaiusercontent.com/a", 10)).rejects.toThrow(/not https/);
    await expect(safeGet("https://127.0.0.1/a", 10)).rejects.toThrow(/bare address/);
    await expect(safeGet("https://u:p@files.oaiusercontent.com/a", 10)).rejects.toThrow(/sign-in/);
    await expect(safeGet("https://localhost/a", 10)).rejects.toThrow(/not a public address/);
  });
  it("every grant and withdrawal leaves a timed line", async () => {
    await start(true);
    const g = new FileGrants(dir);
    g.revoke("astra-desk", ITEM); g.revoke("astra-desk", ITEM);
    const lines = readFileSync(g.history, "utf8").trim().split(/\r?\n/);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(new RegExp(`^\\d{4}-\\d\\d-\\d\\dT[\\d:.]+Z granted astra-desk ${ITEM} ${SLOT},ca-lump-02-tail$`));
    expect(lines[1]).toMatch(new RegExp(`Z withdrawn astra-desk ${ITEM}$`));
  });
  it("a damaged grants file grants nothing", async () => {
    await start(true);
    writeFileSync(join(dir, "file-grants.json"), "{not json");
    expect(new FileGrants(dir).list()).toEqual([]);
    expect(await tools("astra-desk")).not.toContain(FILE_TOOL_NAME);
  });
  it("the daemon writes the hand-over to the access record only for a standing key with its agent", async () => {
    await start(true);
    const rows: Array<Record<string, unknown>> = [];
    const store = { isAvailable: () => true, queryFirst: async (_s: string, b: Record<string, unknown>) => { rows.push(b.entry as Record<string, unknown>); return [{ id: "x" }]; }, queryExec: async () => {} } as never;
    expect(await keyEvents(store, { op: "file", agent: "astra", scope: { memories: [], desk: [], standing: true, key: "astra-desk" }, item: ITEM, slot: SLOT, outcome: "attempt" })).toEqual({ ok: true });
    expect(rows[0]).toMatchObject({ key: "astra-desk", agent: "astra", tool: "file", action: "attempt", target: `${ITEM} ${SLOT}`, outcome: "allowed", returned: [] });
    expect(await keyEvents(store, { op: "file", agent: "astra", scope: { memories: [], desk: [], key: "plain" }, item: ITEM, slot: SLOT, outcome: "attempt" })).toMatchObject({ ok: false });
    const std = { memories: [], desk: [], standing: true, key: "astra-desk" };
    await keyEvents(store, { op: "file", agent: "astra", scope: std, item: ITEM, slot: SLOT });
    expect(rows[1]).toMatchObject({ action: "receive", outcome: "refused" });
    await keyEvents(store, { op: "file", agent: "astra", scope: std, item: ITEM, slot: SLOT, outcome: "allowed" });
    expect(rows[2]).toMatchObject({ outcome: "refused" });
    await keyEvents(store, { op: "file", agent: "astra", scope: std, item: ITEM, slot: SLOT, outcome: "kept" });
    expect(rows[3]).toMatchObject({ action: "kept", outcome: "allowed", returned: [`${ITEM} ${SLOT}`] });
    await keyEvents(store, { op: "file", agent: "astra", scope: std, item: ITEM, slot: SLOT, outcome: "not kept" });
    expect(rows[4]).toMatchObject({ action: "not kept", outcome: "refused", returned: [] });
    await keyEvents(store, { op: "file", agent: "astra", scope: std, item: ITEM, slot: SLOT, outcome: "duplicate" });
    expect(rows[5]).toMatchObject({ action: "duplicate", outcome: "allowed", returned: [] });
    expect(rows).toHaveLength(6);
  });
});
