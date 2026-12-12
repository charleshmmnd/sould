/**
 * Who is writing to the shared memory.
 *
 * Sould 1.0 has more than one model on the same memory (Claude Code and OpenAI
 * Codex). A record that does not say who wrote it cannot be weighed: two models
 * repeating one unverified claim still count as one source. Every MCP relay
 * resolves its host once and sends it with each call.
 *
 * Precedence:
 *   - SOULD_AGENT: an explicit pin (the Codex adapter sets SOULD_AGENT=codex).
 *   - Claude Code's own markers (CLAUDE_CODE_SESSION_ID, CLAUDECODE,
 *     CLAUDE_PLUGIN_ROOT): "claude-code".
 *   - otherwise "unknown". Never guessed.
 *
 * The model name is reported only when the host exposes it (SOULD_MODEL, then
 * ANTHROPIC_MODEL). An empty string means not known, which is stored as absent.
 */
export interface AgentIdentity {
  agent: string;
  model: string;
}

const UNSAFE = /[^a-z0-9._:-]/g;

/** Lowercase, trimmed, limited to a conservative character set and length. */
export function cleanIdentityToken(raw: unknown, max = 64): string {
  if (typeof raw !== "string") return "";
  return raw.trim().toLowerCase().replace(UNSAFE, "").slice(0, max);
}

export function resolveAgentIdentity(env: NodeJS.ProcessEnv = process.env): AgentIdentity {
  const pinned = cleanIdentityToken(env.SOULD_AGENT);
  const agent = pinned
    || ((env.CLAUDE_CODE_SESSION_ID || env.CLAUDECODE || env.CLAUDE_PLUGIN_ROOT) ? "claude-code" : "unknown");
  const model = cleanIdentityToken(env.SOULD_MODEL) || cleanIdentityToken(env.ANTHROPIC_MODEL);
  return { agent, model };
}
