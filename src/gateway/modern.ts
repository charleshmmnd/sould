/**
 * The newer way an app can talk to the gateway (MCP revision 2026-07-28): no opening handshake,
 * every request stands alone, and the app first asks "server/discover" to learn what is offered.
 *
 * ChatGPT asks server/discover on every connection. Until this file the gateway answered
 * "Method not found" and ChatGPT fell back to the older handshake. Answering it commits the app
 * to this revision for the requests that follow, so everything it may then ask is answered here:
 * discover, the tool list, a tool call, and the three events methods.
 *
 * It is off unless the gateway is started with SOULD_GATEWAY_MODERN=1. Off, nothing here runs.
 */

export const MODERN_VERSION = "2026-07-28";
const META_VERSION = "io.modelcontextprotocol/protocolVersion";
const META_SERVER = "io.modelcontextprotocol/serverInfo";

export const E_METHOD = -32601, E_REQUEST = -32600, E_VERSION = -32022;
/** How long an app may reuse the discover answer and the tool list. Short, so a change or a switch-off is seen soon. */
export const MODERN_TTL_MS = 60_000;

export interface ModernCtx {
  version: string;
  offersEvents: boolean;
  tools(): Array<Record<string, unknown>>;
  callTool(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>>;
  /** The events methods; each throws an error carrying a numeric code when it refuses. */
  events: Record<"events/list" | "events/subscribe" | "events/unsubscribe", (params: Record<string, unknown>) => Promise<unknown> | unknown>;
}
export interface ModernAnswer { status: number; body?: unknown }

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => Boolean(v) && typeof v === "object" && !Array.isArray(v);

/** True when a request is in the newer revision: it says so in its header or its meta, or it is the discover question itself. */
export function isModern(body: unknown, headers: Record<string, string | string[] | undefined>): boolean {
  if (!isRec(body)) return false;
  if (body.method === "server/discover") return true;
  if (String(headers["mcp-protocol-version"] ?? "") === MODERN_VERSION) return true;
  const meta = isRec(body.params) && isRec(body.params._meta) ? body.params._meta : undefined;
  return meta?.[META_VERSION] === MODERN_VERSION;
}

export async function modernAnswer(body: unknown, ctx: ModernCtx): Promise<ModernAnswer> {
  if (!isRec(body) || body.jsonrpc !== "2.0" || typeof body.method !== "string") {
    return { status: 400, body: { jsonrpc: "2.0", id: null, error: { code: E_REQUEST, message: "Not a single JSON-RPC request." } } };
  }
  const id = body.id as string | number | null | undefined;
  // A notification asks for no answer.
  if (id === undefined || id === null) return { status: 202 };
  const params = isRec(body.params) ? body.params : {};
  const meta = isRec(params._meta) ? params._meta : {};
  const fail = (status: number, code: number, message: string, data?: unknown): ModernAnswer =>
    ({ status, body: { jsonrpc: "2.0", id, error: data === undefined ? { code, message } : { code, message, data } } });
  const done = (result: Rec): ModernAnswer => ({
    status: 200,
    body: { jsonrpc: "2.0", id, result: { ...result, resultType: "complete", _meta: { ...(isRec(result._meta) ? result._meta : {}), [META_SERVER]: { name: "sould", version: ctx.version } } } },
  });

  const asked = meta[META_VERSION];
  if (asked !== undefined && asked !== MODERN_VERSION && body.method !== "server/discover") {
    return fail(400, E_VERSION, `Unsupported protocol version: ${String(asked).slice(0, 40)}.`, { supported: [MODERN_VERSION], requested: String(asked).slice(0, 40) });
  }

  try {
    switch (body.method) {
      case "server/discover":
        return done({
          supportedVersions: [MODERN_VERSION],
          capabilities: ctx.offersEvents ? { tools: {}, events: {} } : { tools: {} },
          // What is offered depends on the key that asked, so it must not be shared between callers.
          ttlMs: MODERN_TTL_MS, cacheScope: "private",
        });
      case "tools/list":
        return done({ tools: ctx.tools(), ttlMs: MODERN_TTL_MS, cacheScope: "private" });
      case "tools/call": {
        const name = typeof params.name === "string" ? params.name : "";
        if (!name) return fail(400, -32602, "A tool call needs the tool's name.");
        const out = await ctx.callTool(name, isRec(params.arguments) ? params.arguments : {});
        return done({ content: Array.isArray(out.content) ? out.content : [], ...(out.isError === true ? { isError: true } : {}) });
      }
      case "events/list":
      case "events/subscribe":
      case "events/unsubscribe": {
        const out = await ctx.events[body.method](params);
        return done(isRec(out) ? out : {});
      }
      default:
        return fail(404, E_METHOD, "Method not found");
    }
  } catch (e) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === "number") return fail(400, code, String((e as Error).message), (e as { data?: unknown }).data);
    throw e;
  }
}
