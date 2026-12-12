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
/** Lowercase, trimmed, limited to a conservative character set and length. */
export declare function cleanIdentityToken(raw: unknown, max?: number): string;
export declare function resolveAgentIdentity(env?: NodeJS.ProcessEnv): AgentIdentity;
